//! Search folding: case and diacritics do not matter, so "tieng viet" finds
//! "Tiếng Việt" and "duong" finds "Đường".

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

fn fold_char(c: char, mut push: impl FnMut(char)) {
    if c.is_ascii() {
        push(c.to_ascii_lowercase());
        return;
    }
    for d in std::iter::once(c).nfd().filter(|d| !is_combining_mark(*d)) {
        match d {
            'đ' | 'Đ' => push('d'),
            _ => d.to_lowercase().filter(|l| !is_combining_mark(*l)).for_each(&mut push),
        }
    }
}

pub fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    text.chars().for_each(|c| fold_char(c, |f| out.push(f)));
    out
}

/// Search terms of a query: all of them have to match.
pub fn terms(query: &str) -> Vec<String> {
    fold(query).split_whitespace().take(8).map(str::to_owned).collect()
}

/// A piece of `text` of about `max` characters around the first match of any
/// term, or `None` when nothing matches or the match is within `visible`.
pub fn excerpt(text: &str, terms: &[String], visible: usize, max: usize) -> Option<String> {
    // (folded text, index of the source character behind every folded byte)
    let (mut folded, mut origin) = (String::with_capacity(text.len()), Vec::with_capacity(text.len()));
    for (i, c) in text.chars().enumerate() {
        fold_char(c, |f| {
            folded.push(f);
            origin.resize(folded.len(), i);
        });
    }
    let at = terms.iter().filter_map(|t| folded.find(t.as_str())).min().map(|byte| origin[byte])?;
    if at < visible {
        return None;
    }
    Some(text.chars().skip(at.saturating_sub(24)).take(max).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_vietnamese() {
        assert_eq!(fold("Đường Trần Hưng Đạo, TIẾNG VIỆT"), "duong tran hung dao, tieng viet");
        // Decomposed input folds the same as composed input.
        assert_eq!(fold("Tie\u{302}\u{301}ng Vie\u{323}\u{302}t"), "tieng viet");
        assert_eq!(fold("İstanbul ẞ"), "istanbul ß");
    }

    #[test]
    fn excerpts_far_matches() {
        let text = format!("{}Đường cuối cùng", "ký tự ".repeat(200));
        let cut = excerpt(&text, &terms("duong"), 200, 60).unwrap();
        assert!(cut.contains("Đường cuối"), "{cut}");
        assert!(excerpt("Đường gần", &terms("duong"), 200, 60).is_none());
        assert!(excerpt("không có", &terms("duong"), 0, 60).is_none());
    }
}
