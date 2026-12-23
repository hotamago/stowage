//! What a text is and how it is shown in one or two lines.

use percent_encoding::percent_decode_str;

use crate::Kind;

/// Characters kept for the row in the list.
pub const PREVIEW_CHARS: usize = 300;

pub fn kind_of_text(head: &str, complete: bool) -> Kind {
    let text = head.trim();
    if !complete || text.is_empty() || text.len() > 4096 || text.contains(char::is_whitespace) {
        return if complete && is_color(text) { Kind::Color } else { Kind::Text };
    }
    let lower = text.get(..12).unwrap_or(text).to_ascii_lowercase();
    if ["http://", "https://", "ftp://", "mailto:"]
        .iter()
        .any(|p| lower.starts_with(p) && text.len() > p.len() + 2)
    {
        Kind::Link
    } else if is_color(text) {
        Kind::Color
    } else {
        Kind::Text
    }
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
