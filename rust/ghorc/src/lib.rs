//! ghorc v2: one binary for the daemon, the CLI and the hooks.
//!
//! For now: the wire contract (`proto`), the pipe transport, the CLI and the mock
//! server (`mock`); see `docs/v2/protocol.md`.

pub mod cli;
pub mod mock;
pub mod pipe;
pub mod proto;
pub mod transport;

/// Version of this binary.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
