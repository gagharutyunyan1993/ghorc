//! ghorc v2: one binary for the daemon, the CLI and the hooks.
//!
//! For now: the wire contract (`proto`), the pipe transport, the CLI, the mock server
//! (`mock`), the ownership of one run's process tree (`run`; see `docs/v2/protocol.md`)
//! and `hook`: `ghorc hook <Event>` (`docs/v2/hooks-plan.md`).

pub mod autostart;
pub mod cli;
pub mod daemon;
pub mod hook;
pub mod mock;
pub mod notify;
pub mod pipe;
pub mod proto;
pub mod run;
pub mod transport;

/// Version of this binary.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
