//! Receives clipboard bytes of unknown length. Small contents stay in memory,
//! large ones go to a file straight away so the service never holds them.

use std::fs::File;
use std::io::{self, BufReader, Cursor, Read, Write};
use std::path::{Path, PathBuf};

use tempfile::NamedTempFile;

/// Up to this size the content lives inside the database.
pub const INLINE_MAX: usize = 64 << 10;
/// Bytes kept for classification, preview and search.
pub const HEAD_MAX: usize = 64 << 10;
/// Without a usable disk nothing larger than this is kept (in memory).
pub const MEMORY_MAX: usize = 16 << 20;

#[derive(Debug, thiserror::Error)]
pub enum BodyError {
    #[error("content is larger than the limit")]
    TooLarge,
}

pub enum Data {
    Memory(Vec<u8>),
    File(NamedTempFile),
}

/// A complete content with its hash.
pub struct Body {
    pub data: Data,
    pub size: u64,
    pub hash: blake3::Hash,
    head: Vec<u8>,
}

impl Body {
    pub fn from_bytes(bytes: Vec<u8>) -> Self {
        let head = bytes[..bytes.len().min(HEAD_MAX)].to_vec();
        Self { size: bytes.len() as u64, hash: blake3::hash(&bytes), head, data: Data::Memory(bytes) }
    }

    /// First bytes as text. A character cut at the end is dropped.
    pub fn head_text(&self) -> String {
        let mut head = &self.head[..];
        if self.size as usize > head.len() {
            while head.last().is_some_and(|b| b & 0xc0 == 0x80) {
                head = &head[..head.len() - 1];
            }
            if head.last().is_some_and(|b| *b >= 0xc0) {
                head = &head[..head.len() - 1];
            }
        }
        String::from_utf8_lossy(head).into_owned()
    }

    pub fn head_complete(&self) -> bool {
        self.size as usize <= self.head.len()
    }

    pub fn open(&self) -> io::Result<Box<dyn BufSeek>> {
        Ok(match &self.data {
            Data::Memory(bytes) => Box::new(Cursor::new(bytes.clone())),
            Data::File(file) => Box::new(BufReader::new(file.reopen()?)),
        })
    }
}

pub trait BufSeek: io::BufRead + io::Seek + Send {}
impl<T: io::BufRead + io::Seek + Send> BufSeek for T {}

pub struct BodyWriter {
    spool: PathBuf,
    limit: u64,
    memory: Vec<u8>,
    file: Option<NamedTempFile>,
    head: Vec<u8>,
    hasher: blake3::Hasher,
    size: u64,
}

impl BodyWriter {
    /// `spool` is the directory for large contents (same file system as the blobs).
    pub fn new(spool: &Path, limit: u64) -> Self {
        Self {
            spool: spool.to_owned(),
            limit,
            memory: Vec::new(),
            file: None,
            head: Vec::new(),
            hasher: blake3::Hasher::new(),
            size: 0,
        }
    }

    pub fn write(&mut self, chunk: &[u8]) -> Result<(), BodyError> {
        self.size += chunk.len() as u64;
        if self.size > self.limit {
            return Err(BodyError::TooLarge);
        }
        self.hasher.update(chunk);
        let room = HEAD_MAX - self.head.len();
        self.head.extend_from_slice(&chunk[..chunk.len().min(room)]);
        match &mut self.file {
            None => self.memory.extend_from_slice(chunk),
            Some(file) => {
                if let Err(e) = file.write_all(chunk) {
                    self.unspool(e, chunk)?;
                }
            }
        }
        if self.file.is_none() && self.memory.len() > INLINE_MAX {
            let spooled = NamedTempFile::with_prefix_in(".part-", &self.spool)
                .and_then(|mut f| f.write_all(&self.memory).map(|()| f));
            match spooled {
                Ok(file) => {
                    self.file = Some(file);
                    self.memory = Vec::new();
                }
                Err(_) if self.memory.len() > MEMORY_MAX => return Err(BodyError::TooLarge),
                Err(_) => {}
            }
        }
        Ok(())
    }

    /// The disk filled up half way: go on in memory if the content is small enough.
    fn unspool(&mut self, error: io::Error, chunk: &[u8]) -> Result<(), BodyError> {
        tracing::warn!("cannot spool clipboard content: {error}");
        let file = self.file.take().ok_or(BodyError::TooLarge)?;
        let before = self.size - chunk.len() as u64;
        if self.size > MEMORY_MAX as u64 {
            return Err(BodyError::TooLarge);
        }
        let mut bytes = Vec::with_capacity(self.size as usize);
        file.reopen()
            .and_then(|f| f.take(before).read_to_end(&mut bytes))
            .map_err(|_| BodyError::TooLarge)?;
        if bytes.len() as u64 != before {
            return Err(BodyError::TooLarge);
        }
        bytes.extend_from_slice(chunk);
        self.memory = bytes;
        Ok(())
    }

    pub fn finish(self) -> Body {
        Body {
            data: self.file.map_or(Data::Memory(self.memory), Data::File),
            size: self.size,
            hash: self.hasher.finalize(),
            head: self.head,
        }
    }
}

/// Stored content handed back to the caller.
#[derive(Debug)]
pub enum Content {
    Memory(Vec<u8>),
    File(File),
}

impl Content {
    pub fn into_bytes(self) -> io::Result<Vec<u8>> {
        match self {
            Content::Memory(bytes) => Ok(bytes),
            Content::File(mut file) => {
                let mut out = Vec::new();
                file.read_to_end(&mut out)?;
                Ok(out)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spools_large_contents() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = BodyWriter::new(dir.path(), 1 << 20);
        let data: Vec<u8> = (0..200_000u32).map(|i| i as u8).collect();
        data.chunks(8192).for_each(|c| w.write(c).unwrap());
        let body = w.finish();
        assert!(matches!(body.data, Data::File(_)));
        assert_eq!(body.hash, blake3::hash(&data));
        let mut back = Vec::new();
        body.open().unwrap().read_to_end(&mut back).unwrap();
        assert_eq!(back, data);
        drop(body);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "temporary file removed");
    }

    #[test]
    fn stays_in_memory_without_a_disk() {
        let mut w = BodyWriter::new(Path::new("/nonexistent"), 1 << 20);
        w.write(&vec![b'x'; 300_000]).unwrap();
        assert!(matches!(w.finish().data, Data::Memory(v) if v.len() == 300_000));
        let mut w = BodyWriter::new(Path::new("/nonexistent"), 1 << 30);
        assert!((0..40).any(|_| w.write(&vec![b'x'; 1 << 20]).is_err()));
    }

    #[test]
    fn enforces_the_limit_and_cuts_on_characters() {
        let mut w = BodyWriter::new(Path::new("/nonexistent"), 10);
        assert!(w.write(&[0; 11]).is_err());
        let text = "ệ".repeat(HEAD_MAX);
        let body = Body::from_bytes(text.into_bytes());
        assert!(!body.head_complete());
        assert!(body.head_text().chars().all(|c| c == 'ệ'));
    }
}
