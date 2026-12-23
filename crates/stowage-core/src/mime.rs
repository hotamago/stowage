//! Which of the offered formats to read. The first one is the primary format:
//! it identifies the entry and is what gets pasted.

use crate::Config;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Text,
    Html,
    Image,
    Files,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Text => "text",
            Role::Html => "html",
            Role::Image => "image",
            Role::Files => "files",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted {
    pub mime: String,
    pub role: Role,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    /// A password manager marked the content as secret.
    Secret,
    ExcludedApp,
    /// Nothing we can store (or the format is switched off).
    Unsupported,
}

impl Skip {
    pub fn as_str(self) -> &'static str {
        match self {
            Skip::Secret => "secret",
            Skip::ExcludedApp => "excluded",
            Skip::Unsupported => "unsupported",
        }
    }
}

/// Markers set by password managers (KeePassXC, Bitwarden, 1Password, Secrets,
/// browsers) and by apps bridged from other systems.
const SECRET: [&str; 4] = [
    "x-kde-passwordmanagerhint",
    "application/x-kde-passwordmanagerhint",
    "org.nspasteboard.concealedtype",
    "org.nspasteboard.transienttype",
];
const TEXT: [&str; 5] = ["text/plain;charset=utf-8", "utf8_string", "text/plain", "string", "text"];
const IMAGE: [&str; 7] =
    ["image/png", "image/webp", "image/jpeg", "image/gif", "image/bmp", "image/x-bmp", "image/tiff"];

fn find(offered: &[String], accepted: &[&str]) -> Option<String> {
    accepted.iter().find_map(|a| offered.iter().find(|o| o.eq_ignore_ascii_case(a))).cloned()
}

pub fn choose(offered: &[String], app_id: &str, config: &Config) -> Result<Vec<Wanted>, Skip> {
    if find(offered, &SECRET).is_some() {
        return Err(Skip::Secret);
    }
    let app = app_id.trim_end_matches(".desktop").to_lowercase();
    if !app.is_empty() && config.excluded_apps.iter().any(|x| x.trim_end_matches(".desktop") == app) {
        return Err(Skip::ExcludedApp);
    }
    let want = |mime, role| Wanted { mime, role };
    let html = find(offered, &["text/html", "text/html;charset=utf-8"]).filter(|_| config.rich_text);
    if let Some(files) = find(offered, &["text/uri-list"]) {
        return Ok(vec![want(files, Role::Files)]);
    }
    // Office apps offer a picture of the copied text as well: text wins.
    if let Some(text) = find(offered, &TEXT) {
        return Ok([Some(want(text, Role::Text)), html.map(|h| want(h, Role::Html))]
            .into_iter()
            .flatten()
            .collect());
    }
    if let Some(image) = find(offered, &IMAGE).filter(|_| config.images) {
        return Ok(vec![want(image, Role::Image)]);
    }
    html.map(|h| vec![want(h, Role::Html)]).ok_or(Skip::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pick(offered: &[&str]) -> Result<Vec<String>, Skip> {
        pick_with(offered, "", &Config::default())
    }

    fn pick_with(offered: &[&str], app: &str, config: &Config) -> Result<Vec<String>, Skip> {
        let offered: Vec<String> = offered.iter().map(|s| s.to_string()).collect();
        choose(&offered, app, config).map(|w| w.into_iter().map(|w| w.mime).collect())
    }

    #[test]
    fn secrets_and_excluded_apps_are_never_read() {
        assert_eq!(pick(&["text/plain", "x-kde-passwordManagerHint"]), Err(Skip::Secret));
        let config = Config { excluded_apps: vec!["org.keepassxc.keepassxc".into()], ..Config::default() };
        assert_eq!(
            pick_with(&["text/plain"], "org.keepassxc.KeePassXC.desktop", &config),
            Err(Skip::ExcludedApp)
        );
        assert!(pick_with(&["text/plain"], "org.gnome.TextEditor.desktop", &config).is_ok());
    }

    #[test]
    fn picks_the_useful_formats() {
        assert_eq!(
            pick(&["TEXT", "text/html", "text/plain", "text/plain;charset=utf-8", "image/png"]).unwrap(),
            ["text/plain;charset=utf-8", "text/html"]
        );
        assert_eq!(pick(&["text/html", "image/jpeg", "image/png"]).unwrap(), ["image/png"]);
        assert_eq!(
            pick(&["x-special/gnome-copied-files", "text/uri-list", "text/plain"]).unwrap(),
            ["text/uri-list"]
        );
        assert_eq!(pick(&["application/x-color"]), Err(Skip::Unsupported));
        let config = Config { images: false, rich_text: false, ..Config::default() };
        assert_eq!(pick_with(&["image/png"], "", &config), Err(Skip::Unsupported));
        assert_eq!(pick_with(&["text/plain", "text/html"], "", &config).unwrap(), ["text/plain"]);
    }
}
