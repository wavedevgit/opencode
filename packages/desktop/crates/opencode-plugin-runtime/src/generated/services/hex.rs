//! Typed host bindings for the `Hex` service.
//! Generated from crates/opencode-plugin-spec/contract.json by `cargo run -p opencode-plugin-spec -- --write`. Do not edit.

#![forbid(unsafe_code)]
#![allow(dead_code, unused_imports, clippy::too_many_arguments)]

use std::collections::BTreeMap;
use std::rc::Rc;

use opencode_plugin_spec as spec;
use rune_psychoscript::bridge::{HostCtx, Key, Val};
use rune_psychoscript::{Data, JsResult};

use crate::bindings::{
    Bytes, EncodeVal, Encoded, HostHandle, RecordWithRaw, TypedCompleter, arg_enum, arg_opt_enum,
    arg_opt_record, arg_opt_record_with_raw, arg_opt_str_vec, arg_opt_val, arg_record_vec,
    arg_record_with_raw, arg_rest_vals, check_method_half, check_service_half,
};
use crate::generated::records;
use crate::js::{
    arg_bool, arg_bytes, arg_decode, arg_f64, arg_i64, arg_opt_bool, arg_opt_bytes,
    arg_opt_f64, arg_opt_i64, arg_opt_str, arg_opt_u64, arg_str, arg_str_vec, arg_u64,
    arg_val, async_method, method,
};

pub const SERVICE: &str = "Hex";
pub const HALVES: &[spec::Half] = &[spec::Half::Window];
pub const SIGNALS: &[&str] = &[];
pub const KEY_TRANSCRIBE_ASYNC: Key = Key::new("TranscribeAsync");
pub const KEY_START_CAPTURE_ASYNC: Key = Key::new("StartCaptureAsync");
pub const KEY_FINISH_CAPTURE_ASYNC: Key = Key::new("FinishCaptureAsync");
pub const KEY_CANCEL_CAPTURE: Key = Key::new("CancelCapture");

/// Typed host implementation trait for `Hex`.
pub trait Service: 'static {
    /// Transcribes 16 kHz mono WAV audio bytes with the first model Hex has ready. Rejects when Hex isn't running, has no model ready, or transcription fails.
    fn transcribe_async(&self, ctx: &mut HostCtx<'_>, wav: Vec<u8>, done: TypedCompleter<String>) -> JsResult<()>;
    /// Starts a microphone capture through Hex, using the microphone chosen in Hex. Resolves with the capture id once Hex is listening. Rejects when Hex isn't running, has no model ready, or the microphone can't start.
    fn start_capture_async(&self, ctx: &mut HostCtx<'_>, done: TypedCompleter<i64>) -> JsResult<()>;
    /// Stops capture `id` and resolves with its transcript, or an empty string when nothing was heard. Rejects when the capture isn't active or Hex can't finish it.
    fn finish_capture_async(&self, ctx: &mut HostCtx<'_>, id: i64, done: TypedCompleter<String>) -> JsResult<()>;
    /// Stops and discards capture `id` without transcribing it. Does nothing when the capture already ended.
    fn cancel_capture(&self, ctx: &mut HostCtx<'_>, id: i64) -> JsResult<()>;
}

/// Registers all `Hex` methods on `obj` using static keys after checking `half`.
pub fn register<S: Service>(ctx: &mut HostCtx<'_>, obj: Val, half: spec::Half, svc: Rc<S>) -> JsResult<()> {
    check_service_half(SERVICE, HALVES, half)?;
    let svc_0 = Rc::clone(&svc);
    async_method(ctx, obj, KEY_TRANSCRIBE_ASYNC.as_str(), move |ctx, args, done| {
        let p0 = arg_bytes(ctx, args, 0)?;
        svc_0.transcribe_async(ctx, p0, TypedCompleter::new(done))
    })?;
    let svc_1 = Rc::clone(&svc);
    async_method(ctx, obj, KEY_START_CAPTURE_ASYNC.as_str(), move |ctx, _args, done| {
        svc_1.start_capture_async(ctx, TypedCompleter::new(done))
    })?;
    let svc_2 = Rc::clone(&svc);
    async_method(ctx, obj, KEY_FINISH_CAPTURE_ASYNC.as_str(), move |ctx, args, done| {
        let p0 = arg_i64(args, 0)?;
        svc_2.finish_capture_async(ctx, p0, TypedCompleter::new(done))
    })?;
    method(ctx, obj, KEY_CANCEL_CAPTURE.as_str(), move |ctx, args| {
        let p0 = arg_i64(args, 0)?;
        Ok(svc.cancel_capture(ctx, p0)?.encode_val(ctx))
    });
    Ok(())
}
