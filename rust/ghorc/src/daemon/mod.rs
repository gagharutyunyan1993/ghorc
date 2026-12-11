//! The daemon (stage 2, `docs/v2/daemon-plan.md`). So far its attempt executor (`exec`: the
//! seam between the core and `run/`) and the attempt logs on disk (`logs`).

pub mod exec;
pub mod logs;
