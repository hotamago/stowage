//! What a text is and how it is shown in one or two lines.

use std::net::{IpAddr, SocketAddr};

use percent_encoding::percent_decode_str;

use crate::Kind;

/// Characters kept for the row in the list.
pub const PREVIEW_CHARS: usize = 300;

pub fn kind_of_text(head: &str, complete: bool) -> Kind {
    let text = head.trim();
    if text.is_empty() {
        return Kind::Text;
    }
    if complete && text.len() <= 4096 {
        if is_color(text) {
            return Kind::Color;
        }
        if !text.contains(char::is_whitespace) {
            let lower = text.get(..12).unwrap_or(text).to_ascii_lowercase();
            if ["http://", "https://", "ftp://", "mailto:"]
                .iter()
                .any(|p| lower.starts_with(p) && text.len() > p.len() + 2)
            {
                return Kind::Link;
            }
            if is_address(text) {
                return Kind::Address;
            }
            if is_email(text) {
                return Kind::Email;
            }
        }
        if is_command(text) {
            return Kind::Command;
        }
    }
    if is_code(text, complete) { Kind::Code } else { Kind::Text }
}

fn is_address(text: &str) -> bool {
    let prefixed =
        |(ip, bits): (&str, &str)| ip.parse::<IpAddr>().is_ok() && bits.parse::<u8>().is_ok_and(|b| b <= 128);
    let mac = |sep: char| {
        let parts = text.split(sep);
        parts.clone().count() == 6
            && parts.clone().all(|p| p.len() == 2 && p.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    text.len() > 2
        && (text.parse::<IpAddr>().is_ok()
            || text.parse::<SocketAddr>().is_ok()
            || text.split_once('/').is_some_and(prefixed)
            || text.strip_prefix("localhost:").is_some_and(|port| port.parse::<u16>().is_ok())
            || mac(':')
            || mac('-'))
}

fn is_email(text: &str) -> bool {
    let word = |s: &str, extra: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && !s.ends_with('.')
            && s.chars().all(|c| c.is_alphanumeric() || extra.contains(c))
    };
    text.split_once('@')
        .is_some_and(|(user, host)| word(user, "._%+-") && word(host, ".-") && host.contains('.'))
}

/// Every line looks like something for a shell prompt.
fn is_command(text: &str) -> bool {
    /// Not words of a sentence.
    const SURE: &[&str] = &[
        "apt",
        "apt-get",
        "aws",
        "bash",
        "brew",
        "bun",
        "cargo",
        "cd",
        "chmod",
        "chown",
        "curl",
        "deno",
        "dnf",
        "docker",
        "dpkg",
        "ffmpeg",
        "flatpak",
        "gcc",
        "gcloud",
        "gh",
        "git",
        "grep",
        "gsettings",
        "helm",
        "journalctl",
        "jq",
        "kubectl",
        "ls",
        "mkdir",
        "mv",
        "npm",
        "npx",
        "pacman",
        "pip",
        "pip3",
        "pnpm",
        "podman",
        "psql",
        "python3",
        "rm",
        "rsync",
        "rustup",
        "scp",
        "sed",
        "snap",
        "ssh",
        "sudo",
        "systemctl",
        "tar",
        "terraform",
        "tmux",
        "unzip",
        "uv",
        "wget",
        "yarn",
        "zsh",
    ];
    /// Words too: only together with an option, a path or a pipe.
    const MAYBE: &[&str] = &[
        "awk", "cat", "code", "cp", "df", "du", "echo", "export", "find", "go", "head", "kill", "ln", "make",
        "mount", "nano", "node", "perl", "ping", "python", "ruby", "sh", "sort", "source", "tail", "time",
        "top", "touch", "vim", "watch", "which", "xargs",
    ];
    let line = |line: &str| {
        let bare = line.strip_prefix("$ ").unwrap_or(line);
        let mut words = bare.split_whitespace();
        let Some(first) = words.next() else { return true };
        let shell = |w: &str| {
            (w.starts_with('-') && w.len() > 1)
                || w.starts_with(['/', '~', '$', '>'])
                || w.starts_with("./")
                || w == "|"
                || w == "&&"
        };
        bare.len() < line.len()
            || (SURE.contains(&first) && bare.contains(' ') && !bare.ends_with(['.', '?', '!']))
            || (first.starts_with("./") && first.len() > 2)
            || (MAYBE.contains(&first) && words.any(shell))
    };
    // A command may go on in the next line after a backslash.
    let joined = text.replace("\\\n", " ");
    joined.lines().count() <= 20 && joined.lines().all(|l| line(l.trim()))
}

fn is_code(text: &str, complete: bool) -> bool {
    if complete
        && text.starts_with(['{', '['])
        && serde_json::from_str::<serde_json::Value>(text)
            .is_ok_and(|v| v.pointer("/0").is_some() || v.as_object().is_some_and(|o| !o.is_empty()))
    {
        return true;
    }
    let tag = text.strip_prefix('<').is_some_and(|t| t.starts_with(|c: char| c.is_ascii_alphabetic()));
    if (tag && text.ends_with('>') && (text.contains("</") || text.contains("/>")))
        || text.starts_with("#!/")
        || text.starts_with("<?xml")
        || text.to_ascii_lowercase().starts_with("<!doctype")
    {
        return true;
    }
    const STARTS: &[&str] = &[
        "#include",
        "#define",
        "#[",
        "//",
        "/*",
        "@media",
        "async ",
        "class ",
        "const ",
        "def ",
        "elif ",
        "else:",
        "enum ",
        "except",
        "export ",
        "fn ",
        "for (",
        "from ",
        "func ",
        "function ",
        "if (",
        "impl ",
        "import ",
        "interface ",
        "let ",
        "local ",
        "namespace ",
        "package ",
        "private ",
        "protected ",
        "pub ",
        "public ",
        "return ",
        "return;",
        "static ",
        "struct ",
        "switch (",
        "try {",
        "type ",
        "use ",
        "using ",
        "var ",
        "while (",
        "SELECT ",
        "INSERT INTO ",
        "UPDATE ",
        "CREATE TABLE ",
    ];
    const INSIDE: &[&str] = &[
        "=>", "->", "::", "();", " == ", " != ", " && ", " || ", " := ", "</", "/>", " = ", "()", "\": ",
        "${",
    ];
    let (mut lines, mut hits, mut strong) = (0, 0, 0);
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()).take(80) {
        let ends = line.ends_with(['{', '}', ';'])
            || line.ends_with("):")
            || line.ends_with("},")
            || line.ends_with("[");
        let starts = STARTS.iter().any(|s| line.starts_with(s));
        let inside = INSIDE.iter().filter(|s| line.contains(*s)).count();
        lines += 1;
        // Words such as "from" and "use" also begin sentences: one sign alone is a weak one.
        let signs = usize::from(ends) + usize::from(starts) + inside.min(2);
        hits += usize::from(signs > 0);
        strong += usize::from(signs > 1);
    }
    strong > 0 && hits * 2 >= lines
}

/// Lines of a text, blank ones at the end not counted.
pub fn count_lines(text: &str) -> u32 {
    u32::try_from(text.trim_end().lines().count()).unwrap_or(u32::MAX)
}

fn is_color(text: &str) -> bool {
    if let Some(hex) = text.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    let lower = text.to_ascii_lowercase();
    let function = ["rgb(", "rgba(", "hsl(", "hsla("].iter().find_map(|p| lower.strip_prefix(p));
    text.len() <= 64
        && function.and_then(|args| args.strip_suffix(')')).is_some_and(|args| {
            let parts = args.split([',', ' ', '/']).filter(|p| !p.is_empty()).collect::<Vec<_>>();
            matches!(parts.len(), 3 | 4)
                && parts
                    .iter()
                    .all(|p| p.trim_end_matches("deg").trim_end_matches('%').parse::<f32>().is_ok())
        })
}

/// One line of printable text: whitespace collapsed, control and direction
/// override characters removed.
pub fn preview(text: &str) -> String {
    let mut out = String::new();
    let (mut count, mut gap) = (0, false);
    for c in text.chars() {
        if c.is_whitespace() {
            gap = !out.is_empty();
            continue;
        }
        if c.is_control()
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        {
            continue;
        }
        if std::mem::take(&mut gap) {
            out.push(' ');
            count += 1;
        }
        out.push(c);
        count += 1;
        if count >= PREVIEW_CHARS {
            break;
        }
    }
    out
}

/// Visible text of an HTML fragment, good enough for a preview and for search.
pub fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let mut rest = html;
    while let Some(open) = rest.find('<') {
        out.push_str(&rest[..open]);
        let tag = &rest[open..];
        let name: String = tag[1..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        // The content of these is not text.
        let end = if matches!(name.as_str(), "style" | "script" | "title") {
            tag.to_ascii_lowercase()
                .find(&format!("</{name}"))
                .map(|i| i + tag[i..].find('>').unwrap_or(tag.len() - i - 1))
        } else if tag.starts_with("<!--") {
            tag.find("-->").map(|i| i + 2)
        } else {
            tag.find('>')
        };
        if !matches!(
            name.as_str(),
            "b" | "i" | "u" | "a" | "em" | "strong" | "span" | "code" | "font" | "sub" | "sup" | ""
        ) {
            out.push('\n');
        }
        rest = end.map_or("", |e| &tag[e + 1..]);
    }
    out.push_str(rest);
    for (entity, c) in
        [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")]
    {
        if out.contains(entity) {
            out = out.replace(entity, c);
        }
    }
    out
}

/// Paths (or URIs, when they are not local) of a `text/uri-list`.
pub fn uri_list(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|uri| match uri.strip_prefix("file://") {
            Some(path) => {
                percent_decode_str(&path[path.find('/').unwrap_or(0)..]).decode_utf8_lossy().into_owned()
            }
            None => uri.to_owned(),
        })
        .collect()
}

pub fn files_preview(paths: &[String]) -> String {
    match paths {
        [one] => preview(one),
        many => {
            let names: Vec<&str> = many
                .iter()
                .map(|p| p.trim_end_matches('/').rsplit('/').next().unwrap_or(p))
                .take(20)
                .collect();
            preview(&names.join(", "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_kinds() {
        for (text, kind) in [
            ("https://example.com/a?b=c", Kind::Link),
            ("  HTTPS://EXAMPLE.COM \n", Kind::Link),
            ("https://", Kind::Text),
            ("see https://example.com", Kind::Text),
            ("#7c3aed", Kind::Color),
            ("#12345", Kind::Text),
            ("rgba(10, 20, 30, 0.5)", Kind::Color),
            ("hsl(120deg 50% 50%)", Kind::Color),
            ("rgb(a, b, c)", Kind::Text),
            ("xin chào", Kind::Text),
            ("192.0.2.17", Kind::Address),
            ("192.0.2.17:8080", Kind::Address),
            ("10.0.0.0/8", Kind::Address),
            ("fe80::1", Kind::Address),
            ("localhost:3000", Kind::Address),
            ("00:1a:2b:3c:4d:5e", Kind::Address),
            ("1.2.3", Kind::Text),
            ("14:30", Kind::Text),
            ("user.name@example.org", Kind::Email),
            ("@user", Kind::Text),
            ("git log --oneline --graph --all", Kind::Command),
            ("$ make install", Kind::Command),
            ("cd /tmp\nls -la | head", Kind::Command),
            ("docker run \\\n  --rm alpine", Kind::Command),
            ("find . -name '*.rs'", Kind::Command),
            ("make sure you find the cat", Kind::Text),
            ("git is a version control system.", Kind::Text),
            ("fn main() {\n    println!(\"hello\");\n}", Kind::Code),
            ("{\"a\": [1, 2]}", Kind::Code),
            ("[ghi chú]", Kind::Text),
            ("<div class=\"a\">\n  <b>x</b>\n</div>", Kind::Code),
            ("def f(x):\n    return x + 1", Kind::Code),
            ("const x = items.map(i => i.id);", Kind::Code),
            ("SELECT id FROM users;", Kind::Code),
            ("from here we use the bus", Kind::Text),
            ("Chào bạn;\nhẹn gặp lại lúc 3 giờ (chiều);", Kind::Text),
            ("a = b", Kind::Text),
            ("đườngđườngđường", Kind::Text),
        ] {
            assert_eq!(kind_of_text(text, true), kind, "{text}");
        }
        assert_eq!(kind_of_text("https://example.com", false), Kind::Text);
    }

    #[test]
    fn previews_are_one_clean_line() {
        assert_eq!(preview("  a\n\n\tb\u{202e}c\u{7}  "), "a bc");
        assert_eq!(preview(&"é".repeat(1000)).chars().count(), PREVIEW_CHARS);
    }

    #[test]
    fn html_becomes_text() {
        let html = "<style>p{color:red}</style><p>Xin <b>chào</b></p><!-- x --><p>a &lt; b &amp;amp;</p>";
        assert_eq!(preview(&html_to_text(html)), "Xin chào a < b &amp;");
        assert_eq!(preview(&html_to_text("a <b unclosed")), "a");
        assert_eq!(html_to_text("<script>x"), "\n");
    }

    #[test]
    fn lists_files() {
        let paths =
            uri_list("# c\r\nfile:///home/a/T%C3%A0i%20li%E1%BB%87u.pdf\r\nfile://host/x\r\nsftp://h/y\r\n");
        assert_eq!(paths, ["/home/a/Tài liệu.pdf", "/x", "sftp://h/y"]);
        assert_eq!(files_preview(&paths[..1]), "/home/a/Tài liệu.pdf");
        assert_eq!(files_preview(&paths), "Tài liệu.pdf, x, y");
    }
}
