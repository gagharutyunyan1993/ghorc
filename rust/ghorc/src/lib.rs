//! ghorc v2: one binary for the daemon, the CLI and the hooks.
//!
//! For now the crate holds only the wire contract (`proto`); see `docs/v2/protocol.md`.

pub mod proto;

/// Version of this binary.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
