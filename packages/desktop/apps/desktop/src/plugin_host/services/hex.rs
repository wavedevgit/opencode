//! `Hex` service: speech-to-text through the local Hex app's HTTP API (`hex-client`).
//! Transcription and capture run on short-lived threads so a model load or slow request never
//! stalls the shared plugin task workers or the UI thread.

#![forbid(unsafe_code)]

use std::rc::Rc;

use opencode_plugin_runtime::bindings::{TypedCompleter, services::hex as binding};

use super::{HostCtx, JsResult, Val, spec_half};
use crate::plugin_host::vm::Vmx;

struct HexHost {
    vmx: Rc<Vmx>,
}

impl binding::Service for HexHost {
    fn transcribe_async(&self, _ctx: &mut HostCtx<'_>, wav: Vec<u8>, done: TypedCompleter<String>) -> JsResult<()> {
        transcribe(wav, done);
        Ok(())
    }

    fn start_capture_async(&self, _ctx: &mut HostCtx<'_>, done: TypedCompleter<i64>) -> JsResult<()> {
        #[cfg(not(target_arch = "wasm32"))]
        native::start(&self.vmx, done);
        #[cfg(target_arch = "wasm32")]
        {
            let _ = &self.vmx;
            done.reject("Hex isn't available in the browser");
        }
        Ok(())
    }

    fn finish_capture_async(&self, _ctx: &mut HostCtx<'_>, id: i64, done: TypedCompleter<String>) -> JsResult<()> {
        #[cfg(not(target_arch = "wasm32"))]
        native::finish(&self.vmx, id, done);
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (&self.vmx, id);
            done.reject("Hex isn't available in the browser");
        }
        Ok(())
    }

    fn cancel_capture(&self, _ctx: &mut HostCtx<'_>, id: i64) -> JsResult<()> {
        #[cfg(not(target_arch = "wasm32"))]
        native::cancel_from_host(&self.vmx, id);
        #[cfg(target_arch = "wasm32")]
        let _ = (&self.vmx, id);
        Ok(())
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use std::collections::HashMap;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use std::time::{Duration, Instant};

    use opencode_plugin_runtime::bindings::TypedCompleter;

    use crate::plugin_host::plugin::Half;
    use crate::plugin_host::services::Held;
    use crate::plugin_host::vm::Vmx;
    use hex_client::{Cmd, Heard, Problem};

    const RESULT_TTL: Duration = Duration::from_secs(10);
    const SOURCE: &str = "OpenCode Voice";

    struct Capture {
        cmd: Sender<Cmd>,
        start: Option<TypedCompleter<i64>>,
        finish: Option<TypedCompleter<String>>,
        ended: bool,
        ended_at: Option<Instant>,
        result: Option<Result<String, String>>,
    }

    type Registry = Mutex<HashMap<i64, Capture>>;

    fn registry() -> &'static Registry {
        static REGISTRY: OnceLock<Registry> = OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn lock() -> MutexGuard<'static, HashMap<i64, Capture>> {
        registry().lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn next_id() -> i64 {
        static NEXT: AtomicI64 = AtomicI64::new(1);
        NEXT.fetch_add(1, Ordering::Relaxed)
    }

    pub(super) fn start(vmx: &Rc<Vmx>, done: TypedCompleter<i64>) {
        prune_held(&vmx.half);
        let id = next_id();
        let (tx, rx) = mpsc::channel();
        {
            let mut reg = lock();
            reg.insert(
                id,
                Capture {
                    cmd: tx,
                    start: Some(done),
                    finish: None,
                    ended: false,
                    ended_at: None,
                    result: None,
                },
            );
        }
        vmx.half.held.borrow_mut().push((vmx.vm.get(), Held::Hex(id as u64)));
        let spawned = std::thread::Builder::new().name("plugin-hex".into()).spawn(move || {
            let mut heard = |event| on_heard(id, event);
            match crate::dirs::hex_support() {
                Some(support) => {
                    hex_client::dictate(&hex_client::discovery(&support), &support, SOURCE, &rx, &mut heard);
                }
                None => heard(Heard::Failed(Problem::of(hex_client::NOT_RUNNING))),
            }
            worker_returned(id);
        });
        if spawned.is_err() {
            let removed = lock().remove(&id);
            vmx.half
                .held
                .borrow_mut()
                .retain(|(vm, held)| !(*vm == vmx.vm.get() && *held == Held::Hex(id as u64)));
            if let Some(Capture { start: Some(done), .. }) = removed {
                done.reject("Hex couldn't start a capture worker");
            }
        }
    }

    pub(super) fn finish(vmx: &Rc<Vmx>, id: i64, done: TypedCompleter<String>) {
        prune_held(&vmx.half);
        let mut start_reject: Option<TypedCompleter<i64>> = None;
        let mut finish_reject: Option<(TypedCompleter<String>, String)> = None;
        let mut finished: Option<(TypedCompleter<String>, Result<String, String>)> = None;
        {
            let mut reg = lock();
            match reg.get_mut(&id) {
                None => finish_reject = Some((done, format!("Capture {id} is not active"))),
                Some(cap) if cap.ended => {
                    let result = cap.result.take().unwrap_or_else(|| Err("Hex stopped listening".to_owned()));
                    reg.remove(&id);
                    finished = Some((done, result));
                }
                Some(cap) if cap.finish.is_some() => {
                    finish_reject = Some((done, "Capture is already finishing".to_owned()));
                }
                Some(cap) => {
                    cap.finish = Some(done);
                    if cap.cmd.send(Cmd::Stop).is_err() {
                        let cap = reg.remove(&id).expect("capture exists");
                        start_reject = cap.start;
                        if let Some(done) = cap.finish {
                            finish_reject = Some((done, "Hex stopped listening".to_owned()));
                        }
                    }
                }
            }
        }
        if let Some(done) = start_reject {
            done.reject("Hex stopped listening");
        }
        if let Some((done, why)) = finish_reject {
            done.reject(why);
        }
        if let Some((done, result)) = finished {
            match result {
                Ok(text) => done.resolve(text),
                Err(why) => done.reject(why),
            }
        }
        prune_held(&vmx.half);
    }

    pub(super) fn cancel_from_host(vmx: &Rc<Vmx>, id: i64) {
        prune_held(&vmx.half);
        cancel(id);
        prune_held(&vmx.half);
    }

    pub(crate) fn cancel(id: i64) {
        let (start, finish, cmd) = {
            let mut reg = lock();
            match reg.remove(&id) {
                Some(cap) => (cap.start, cap.finish, Some(cap.cmd)),
                None => (None, None, None),
            }
        };
        if let Some(cmd) = cmd {
            let _ = cmd.send(Cmd::Cancel);
        }
        if let Some(done) = start {
            done.reject("Capture cancelled");
        }
        if let Some(done) = finish {
            done.reject("Capture cancelled");
        }
    }

    pub(crate) fn prune_held(half: &Half) {
        let now = Instant::now();
        let mut reg = lock();
        reg.retain(|_, cap| !cap.ended || cap.ended_at.is_some_and(|at| now.saturating_duration_since(at) < RESULT_TTL));
        half.held.borrow_mut().retain(|(_, held)| match held {
            Held::Hex(id) => i64::try_from(*id).is_ok_and(|id| reg.contains_key(&id)),
            _ => true,
        });
    }

    fn on_heard(id: i64, heard: Heard) {
        match heard {
            Heard::Ready => {
                let start = lock().get_mut(&id).and_then(|cap| cap.start.take());
                if let Some(done) = start {
                    done.resolve(id);
                }
            }
            Heard::Partial { .. } => {}
            Heard::Words(text) => {
                let result = if text.trim().is_empty() { Ok(String::new()) } else { Ok(text) };
                finish_heard(id, result);
            }
            Heard::Failed(problem) => {
                let result = if problem.says == "Hex heard nothing" { Ok(String::new()) } else { Err(problem.says) };
                finish_heard(id, result);
            }
        }
    }

    fn finish_heard(id: i64, result: Result<String, String>) {
        let mut start: Option<(TypedCompleter<i64>, String)> = None;
        let mut finish: Option<(TypedCompleter<String>, Result<String, String>)> = None;
        {
            let mut reg = lock();
            if let Some(mut cap) = reg.remove(&id) {
                if let Some(done) = cap.start.take() {
                    let why = match &result {
                        Ok(_) => "Hex stopped before it was ready".to_owned(),
                        Err(why) => why.clone(),
                    };
                    start = Some((done, why));
                }
                if let Some(done) = cap.finish.take() {
                    finish = Some((done, result));
                } else if start.is_none() {
                    cap.ended = true;
                    cap.ended_at = Some(Instant::now());
                    cap.result = Some(result);
                    reg.insert(id, cap);
                }
            }
        }
        if let Some((done, why)) = start {
            done.reject(why);
        }
        if let Some((done, result)) = finish {
            match result {
                Ok(text) => done.resolve(text),
                Err(why) => done.reject(why),
            }
        }
    }

    fn worker_returned(id: i64) {
        let mut start: Option<TypedCompleter<i64>> = None;
        let mut finish: Option<TypedCompleter<String>> = None;
        {
            let mut reg = lock();
            if let Some(cap) = reg.get_mut(&id)
                && !cap.ended
            {
                if cap.start.is_some() || cap.finish.is_some() {
                    let cap = reg.remove(&id).expect("capture exists");
                    start = cap.start;
                    finish = cap.finish;
                } else {
                    cap.ended = true;
                    cap.ended_at = Some(Instant::now());
                    cap.result = Some(Err("Hex stopped listening".to_owned()));
                }
            }
        }
        if let Some(done) = start {
            done.reject("Hex stopped listening");
        }
        if let Some(done) = finish {
            done.reject("Hex stopped listening");
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use native::{cancel, prune_held};

#[cfg(not(target_arch = "wasm32"))]
fn transcribe(wav: Vec<u8>, done: TypedCompleter<String>) {
    let slot = std::sync::Arc::new(std::sync::Mutex::new(Some(done)));
    let worker_slot = slot.clone();
    let spawned = std::thread::Builder::new().name("plugin-hex".into()).spawn(move || {
        let result = (|| {
            let support = crate::dirs::hex_support().ok_or_else(|| hex_client::NOT_RUNNING.to_owned())?;
            let hex = hex_client::Hex::connect(&support, "OpenCode Voice")?;
            hex.transcribe_bytes(&wav)
        })();
        if let Some(done) = worker_slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            match result {
                Ok(text) => done.resolve(text),
                Err(err) => done.reject(err),
            }
        }
    });
    if spawned.is_err()
        && let Some(done) = slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take()
    {
        done.reject("Hex couldn't start a transcription worker");
    }
}

#[cfg(target_arch = "wasm32")]
fn transcribe(_wav: Vec<u8>, done: TypedCompleter<String>) {
    done.reject("Hex isn't available in the browser");
}

pub fn build(ctx: &mut HostCtx<'_>, vmx: &Rc<Vmx>, obj: Val) -> JsResult<()> {
    binding::register(ctx, obj, spec_half(vmx.half.kind), Rc::new(HexHost { vmx: vmx.clone() }))
}
