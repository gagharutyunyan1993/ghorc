//! The daemon (stage 2, `docs/v2/daemon-plan.md`): the store (`store*`), the core over it
//! (`core*`, `check`), the attempt executor (`exec`: the seam between the core and `run/`) and the
//! attempt logs on disk (`logs`). The executor and the server are connected to the core through
//! its two seams (`Executor`, `Host`).

pub mod acl;
pub mod alarm;
mod allow;
pub mod awake;
pub mod check;
pub mod core;
mod core_cmds;
mod core_sched;
pub mod core_watch;
pub mod dialog;
pub mod exec;
mod fact;
mod flow;
mod flow_act;
mod flow_core;
mod flow_decide;
pub mod gates;
pub mod herdr;
mod holds;
pub mod host;
mod ladder;
pub mod limit;
pub mod logs;
pub(crate) mod migrate;
pub mod notice;
pub mod nudge;
mod orders;
mod react;
pub mod real;
mod receipts;
pub mod report;
pub mod screen;
pub mod server;
mod starts;
pub mod store;
pub mod store_memory;
pub mod store_sqlite;
mod storm;
pub mod svclog;
pub mod sweep;
pub mod wake;
pub mod watch;

#[cfg(test)]
mod core_tests;
#[cfg(test)]
mod holds_tests;
#[cfg(test)]
mod ladder_tests;
#[cfg(test)]
mod store_tests;
