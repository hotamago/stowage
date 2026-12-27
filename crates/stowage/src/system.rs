//! Small pieces of Linux: sealed memory files and systemd notifications.

use std::fs::File;
use std::io::{self, Seek, Write};
use std::os::fd::OwnedFd;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixDatagram};
use std::time::Duration;

use rustix::fs::{FallocateFlags, MemfdFlags, SealFlags, fallocate, fcntl_add_seals, memfd_create};
use stowage_core::body::Content;

/// Give the memory of a picture back to the system as soon as it is freed. By default, glibc takes the first one as a
/// sign that large blocks are normal here, and from then on keeps hundreds of megabytes for later.
pub fn return_large_blocks() {
    // SAFETY: only changes a number inside of the allocator, which may be done at any time.
    #[cfg(target_env = "gnu")]
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 1 << 20);
    }
}

/// A sealed memory file with the content. The shell maps it, so it must never
/// shrink or change: a damaged disk or a truncated file would crash the shell.
pub fn sealed(content: Content) -> io::Result<OwnedFd> {
    let mut out = File::from(memfd_create("stowage", MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING)?);
    match content {
        Content::Memory(bytes) => out.write_all(&bytes)?,
        Content::File(mut file) => drop(io::copy(&mut file, &mut out)?),
    }
    out.rewind()?;
    fcntl_add_seals(&out, SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE | SealFlags::SEAL)?;
    Ok(out.into())
}

/// A memory file of `size` bytes that may be written but never shrinks or grows:
/// the shell maps it once and keeps the mapping.
pub fn shared(size: u64) -> io::Result<File> {
    let file = File::from(memfd_create("stowage-view", MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING)?);
    file.set_len(size)?;
    fcntl_add_seals(&file, SealFlags::SHRINK | SealFlags::GROW | SealFlags::SEAL)?;
    Ok(file)
}

/// Give the memory back at once, although the shell may keep its mapping a while.
pub fn blank(file: &File, size: u64) -> io::Result<()> {
    fallocate(file, FallocateFlags::PUNCH_HOLE | FallocateFlags::KEEP_SIZE, 0, size)
        .map_err(std::io::Error::from)
}

/// Tell systemd something (`WATCHDOG=1`). Does nothing outside of a unit.
pub fn notify(state: &str) {
    let Some(path) = std::env::var_os("NOTIFY_SOCKET") else { return };
    let send = || -> io::Result<usize> {
        let address = match path.to_str().and_then(|p| p.strip_prefix('@')) {
            Some(name) => SocketAddr::from_abstract_name(name)?,
            None => SocketAddr::from_pathname(&path)?,
        };
        UnixDatagram::unbound()?.send_to_addr(state.as_bytes(), &address)
    };
    if let Err(e) = send() {
        tracing::debug!("cannot notify systemd: {e}");
    }
}

/// How often the watchdog of the unit wants to hear from us.
pub fn watchdog_period() -> Option<Duration> {
    let usec: u64 = std::env::var("WATCHDOG_USEC").ok()?.parse().ok()?;
    Some(Duration::from_micros((usec / 3).max(100_000)))
}
