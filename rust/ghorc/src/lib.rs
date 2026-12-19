//! ghorc v2: one binary for the daemon, the CLI and the hooks.
//!
//! For now: the wire contract (`proto`), the pipe transport, the CLI, the mock server
//! (`mock`), the ownership of one run's process tree (`run`; see `docs/v2/protocol.md`)
//! and `hook`: `ghorc hook <Event>` (`docs/v2/hooks-plan.md`).

pub mod autostart;
pub mod cli;
pub mod daemon;
pub mod elev;
pub mod hook;
pub mod mock;
pub mod notify;
pub mod pipe;
pub mod procs;
pub mod proto;
pub mod receipts;
pub mod run;
pub mod transport;
pub mod update;
pub mod wait;

/// Version of this binary.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// What a client says when `hello` came from a service of another build than this program.
pub fn version_note(hello: &serde_json::Value) -> Option<String> {
    let daemon = hello["daemon_version"].as_str().unwrap_or("?");
    let theirs = &hello["proto"];
    (daemon != VERSION || *theirs != proto::PROTO).then(|| {
        format!(
            "the ghorc service is version {daemon} (proto {theirs}), this program is {VERSION} (proto {}): update the service or the plugin",
            proto::PROTO
        )
    })
}
