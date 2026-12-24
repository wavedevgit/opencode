//! Marks of the external coding agents, which `provider_icons` has none for. Single-colour shapes from LobeHub's icon
//! set (`@lobehub/icons-static-svg` 1.107.0, MIT).

use rune::Icon;

static AGY: Icon = Icon {
    name: "antigravity",
    view: 24.0,
    body: r#"<path fill-rule="evenodd" clip-rule="evenodd" d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" fill="currentColor"/>"#,
};

static CURSOR: Icon = Icon {
    name: "cursor",
    view: 24.0,
    body: r#"<path fill-rule="evenodd" clip-rule="evenodd" d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" fill="currentColor"/>"#,
};

static KIRO: Icon = Icon {
    name: "kiro",
    view: 24.0,
    body: r#"<path fill-rule="evenodd" clip-rule="evenodd" d="M4.594 6.677C6.67-2.226 18.746-2.211 21.16 6.632c.353 1.297 1.725 7.582-1.673 13.747-1.545 2.797-5.841 5.49-6.99 1.883C8.6 25.477 3.315 24.1 5.789 18.609l-.318.143c-3.57 1.305-3.863-1.208-3.173-2.513.45-.84.727-1.335.937-1.897.353-.975.458-1.568.593-2.498.27-1.837.277-3.607.765-5.167zm8.37.01a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.214-.705 1.214-1.89 0-.622-.127-1.125-.367-1.455a1.014 1.014 0 00-.855-.435zm4.08 0a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.215-.705 1.215-1.89 0-.622-.128-1.125-.368-1.455a1.014 1.014 0 00-.855-.435z" fill="currentColor"/>"#,
};

static JUNIE: Icon = Icon {
    name: "junie",
    view: 24.0,
    body: r#"<path fill-rule="evenodd" clip-rule="evenodd" d="M24 9.333C24 18.666 20 24 9.333 24H8v-8h1.333C14 16 16 14 16 9.333V8h8v1.333zM8 16H0V8h8v8zM16 8H8V0h8v8z" fill="currentColor"/>"#,
};

/// The mark of agent `id`, its provider id in OpenCode. Claude Code wears Claude's spark, as every Claude model does.
pub(crate) fn named(id: &str) -> Option<&'static Icon> {
    match id {
        "claude-code" => rune_theme_opencode::provider_icons::named("claude-agent"),
        "agy" => Some(&AGY),
        "cursor" => Some(&CURSOR),
        "kiro" => Some(&KIRO),
        "junie" => Some(&JUNIE),
        _ => None,
    }
}
