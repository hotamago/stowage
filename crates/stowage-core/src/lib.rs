//! Storage and classification for the Stowage clipboard history. No D-Bus and
//! no GNOME in here: everything is testable with plain files.

pub mod body;
pub mod classify;
pub mod fold;
pub mod import;
pub mod library;
pub mod mime;
pub mod picture;
pub mod store;

use serde::{Deserialize, Serialize};

/// What the user configured. The extension pushes it, the store remembers it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Unpinned entries to keep.
    pub max_entries: u32,
    /// Bytes to keep in total. Pinned entries count but are never evicted.
    pub max_total_bytes: u64,
    /// Larger clipboard contents are not recorded.
    pub max_item_bytes: u64,
    /// Unpinned entries older than this many days are dropped (0 = never).
    pub expire_days: u32,
    pub pinned_first: bool,
    /// Move an entry to the top when it is used again.
    pub move_to_top: bool,
    pub images: bool,
    pub rich_text: bool,
    /// Lower-case application ids that are never recorded.
    pub excluded_apps: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_entries: 500,
            max_total_bytes: 256 << 20,
            max_item_bytes: 64 << 20,
            expire_days: 0,
            pinned_first: true,
            move_to_top: true,
            images: true,
            rich_text: true,
            excluded_apps: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Text,
    /// Source code, JSON, markup.
    Code,
    /// Something for a shell prompt.
    Command,
    /// IP address, with or without port or prefix, or a MAC address.
    Address,
    Email,
    Link,
    Color,
    Files,
    Image,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Text => "text",
            Kind::Code => "code",
            Kind::Command => "command",
            Kind::Address => "address",
            Kind::Email => "email",
            Kind::Link => "link",
            Kind::Color => "color",
            Kind::Files => "files",
            Kind::Image => "image",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        use Kind::*;
        [Text, Code, Command, Address, Email, Link, Color, Files, Image].into_iter().find(|k| k.as_str() == s)
    }
}
