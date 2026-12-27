//! `stowage run` is the service, everything else is a client of it.

mod bus;
mod service;
mod system;
mod view;

use std::io::{self, IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use bus::{Stowage, StowageProxy};
use clap::{Parser, Subcommand};
use futures_util::StreamExt;
use service::Service;
use stowage_core::library::Library;

#[derive(Parser)]
#[command(version, about = "Clipboard history for GNOME Shell")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the service (systemd does this)
    Run,
    /// List entries, newest first
    List {
        /// Words to search for (case and accents do not matter)
        query: Vec<String>,
        /// all, pinned, text, links, images or files
        #[arg(short, long, default_value = "all")]
        filter: String,
        #[arg(short = 'n', long, default_value_t = 20)]
        limit: u32,
    },
    /// Write the content of an entry to standard output
    Show {
        id: u64,
    },
    /// Add standard input to the history
    Add {
        #[arg(long, default_value = "text/plain;charset=utf-8")]
        mime: String,
    },
    Pin {
        ids: Vec<u64>,
    },
    Unpin {
        ids: Vec<u64>,
    },
    /// Delete entries (they can be restored for 15 seconds)
    Delete {
        ids: Vec<u64>,
    },
    /// Delete everything except pinned entries
    Clear {
        #[arg(long)]
        pinned_too: bool,
    },
    /// Restore what was deleted last
    Undo,
    /// Import the history of the Clipboard Indicator extension
    Import {
        directory: Option<PathBuf>,
    },
    /// Show the state of the service
    Status,
}

fn data_dir() -> Result<PathBuf> {
    let base = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute());
    let base = base.or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
    Ok(base.context("HOME is not set")?.join("stowage"))
}

async fn run() -> Result<()> {
    // Nothing we create is readable by others.
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    system::return_large_blocks();
    let dir = data_dir()?;
    let library = tokio::task::spawn_blocking(move || Library::open(&dir)).await??;
    let service = Service::new(library);
    let connection = zbus::connection::Builder::session()
        .serve_at(bus::PATH, Stowage(service.clone()))
        .name(bus::NAME)
        .build()
        .await
        .context("cannot own the bus name (is another stowage running?)")?;
    let iface = connection.object_server().interface::<_, Stowage>(bus::PATH).await?;
    tokio::spawn(bus::announce(iface, service.clone()));
    if let Some(period) = system::watchdog_period() {
        let service = service.clone();
        tokio::spawn(async move {
            loop {
                // Goes through the library, so a stuck database counts as hung.
                if service.with(|_| ()).await.is_ok() {
                    system::notify("WATCHDOG=1");
                }
                tokio::time::sleep(period).await;
            }
        });
    }
    tracing::info!("stowage {} is ready", env!("CARGO_PKG_VERSION"));
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut messages = zbus::MessageStream::from(&connection);
    loop {
        tokio::select! {
            // The session is over when its bus goes away.
            message = messages.next() => if !matches!(message, Some(Ok(_))) { return Ok(()) },
            _ = tick.tick() => service.maintain().await,
            _ = terminate.recv() => return Ok(()),
            _ = tokio::signal::ctrl_c() => return Ok(()),
        }
    }
}

async fn client(command: Command) -> Result<()> {
    let bus = zbus::Connection::session().await.context("no session bus")?;
    let stowage =
        StowageProxy::builder(&bus).cache_properties(zbus::proxy::CacheProperties::No).build().await?;
    let mut out = io::stdout().lock();
    match command {
        Command::Run => unreachable!("handled by main"),
        Command::List { query, filter, limit } => {
            let (total, _, rows) = stowage.list(query.join(" "), filter, 0, limit).await?;
            for (id, kind, preview, _, pinned, ..) in &rows {
                writeln!(out, "{id}\t{kind}{}\t{preview}", if *pinned { "*" } else { "" })?;
            }
            if io::stderr().is_terminal() {
                eprintln!("{} of {total}", rows.len());
            }
        }
        Command::Show { id } => {
            let (mime, _, fd) = stowage.open(id, false, false).await?;
            if mime.starts_with("image/") && io::stdout().is_terminal() {
                bail!("this is {mime}: redirect it to a file");
            }
            let mut file = std::fs::File::from(std::os::fd::OwnedFd::from(fd));
            io::copy(&mut file, &mut out)?;
        }
        Command::Add { mime } => {
            let (capture, verdict, _, pipes) =
                stowage.begin_capture(vec![mime], String::new(), false).await?;
            let Some(pipe) = pipes.into_iter().next() else { bail!("not recorded: {verdict}") };
            let mut pipe = tokio::net::unix::pipe::Sender::from_owned_fd(pipe.into())?;
            let mut data = Vec::new();
            io::stdin().read_to_end(&mut data)?;
            let sent = tokio::io::AsyncWriteExt::write_all(&mut pipe, &data).await;
            drop(pipe);
            let (id, outcome) = stowage.finish_capture(capture, vec![sent.is_ok()]).await?;
            writeln!(out, "{outcome}\t{id}")?;
        }
        Command::Pin { ids } => stowage.set_pinned(ids, true).await?,
        Command::Unpin { ids } => stowage.set_pinned(ids, false).await?,
        Command::Delete { ids } => writeln!(out, "{} deleted", stowage.delete(ids).await?.0)?,
        Command::Clear { pinned_too } => writeln!(out, "{} deleted", stowage.clear(pinned_too).await?.0)?,
        Command::Undo => writeln!(out, "{} restored", stowage.undo().await?)?,
        Command::Import { directory } => {
            let directory = directory.map(std::path::absolute).transpose()?.unwrap_or_default();
            let (added, skipped) =
                stowage.import_clipboard_indicator(directory.display().to_string()).await?;
            writeln!(out, "{added} imported, {skipped} skipped")?;
        }
        Command::Status => {
            let mut status: Vec<_> = stowage.status().await?.into_iter().collect();
            status.sort_by(|a, b| a.0.cmp(&b.0));
            for (key, value) in status {
                let value = value.to_string();
                writeln!(out, "{key}\t{}", value.trim_matches('"'))?;
            }
        }
    }
    Ok(())
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_writer(io::stderr)
        .without_time()
        .init();
    match Cli::parse().command {
        Command::Run => run().await,
        command => client(command).await,
    }
}
