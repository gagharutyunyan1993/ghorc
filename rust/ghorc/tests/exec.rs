//! The attempt executor on the stub (stage 2, D3): cancel and deadline kill the tree, a
//! neighbour lives, `logs` returns the stub's output byte for byte, silence and process
//! count are reported, the CPU is shared, old logs go.

mod common;

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use common::*;
use ghorc::daemon::exec::{Cancelled, Config, Executor, Key, Launch, Sink, Watch};
use ghorc::daemon::logs::{self, LogState};
use ghorc::proto::{LogStream, LogsArgs, Outcome};
use ghorc::run::{self, Snapshot, Started};

const LONG: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Rec {
    log: Mutex<Vec<(Key, String, Instant)>>,
    changed: Condvar,
    deadlines: Mutex<Vec<(SystemTime, SystemTime)>>,
}

impl Rec {
    fn add(&self, key: &Key, what: String) {
        self.log
            .lock()
            .unwrap()
            .push((key.clone(), what, Instant::now()));
        self.changed.notify_all();
    }

    /// Events of `key` starting with `prefix`: their text and time.
    fn of(&self, key: &Key, prefix: &str) -> Vec<(String, Instant)> {
        let log = self.log.lock().unwrap();
        log.iter()
            .filter(|e| &e.0 == key && e.1.starts_with(prefix))
            .map(|e| (e.1.clone(), e.2))
            .collect()
    }
}

impl Sink for Rec {
    fn running(&self, key: &Key, started: Started, deadline: SystemTime) {
        self.deadlines.lock().unwrap().push((started.at, deadline));
        self.add(key, "running".into());
    }
    fn outcome(&self, key: &Key, o: &Outcome) -> Result<(), String> {
        self.add(key, format!("outcome {o:?}"));
        Ok(())
    }
    fn watch(&self, key: &Key, w: Watch) {
        self.add(key, format!("watch {w:?}"));
    }
    fn finished(&self, key: &Key, s: &Snapshot) {
        self.add(key, format!("finished {}", s.truncated));
    }
}

struct Rig {
    ex: Arc<Executor>,
    rec: Arc<Rec>,
    root: std::path::PathBuf,
}

fn rig(name: &str) -> Rig {
    let root = dir(name);
    let rec = Arc::new(Rec::default());
    let ex = Arc::new(Executor::new(Config::new(root.join("runs")), rec.clone()));
    Rig { ex, rec, root }
}

fn key(id: &str) -> Key {
    Key {
        project: "proj".into(),
        run_id: id.into(),
    }
}

/// An attempt of the stub; its pid file is `<root>/<id>.pids`.
fn launch(rig: &Rig, id: &str, args: &[&str]) -> Launch {
    let mut env = run::build_env(None, "proj", id, &daemon_env());
    env.push((
        "STUB_PIDS".into(),
        rig.root
            .join(format!("{id}.pids"))
            .to_string_lossy()
            .into_owned(),
    ));
    let mut cmd = vec![STUB.to_string()];
    cmd.extend(args.iter().map(|s| s.to_string()));
    Launch {
        pin: None,
        key: key(id),
        cmd,
        cwd: rig.root.clone(),
        stdin: None,
        env,
        limits: limits(),
        timeout_s: 60,
        silence_s: 600,
    }
}

fn pids(rig: &Rig, id: &str) -> std::path::PathBuf {
    rig.root.join(format!("{id}.pids"))
}

impl Rig {
    /// Ticks until `done` holds for the events of `key` (or the test fails).
    fn until(&self, what: &str, mut done: impl FnMut(&Rig) -> bool) {
        let end = Instant::now() + LONG;
        while !done(self) {
            assert!(
                Instant::now() < end,
                "timeout: {what}: {:?}",
                self.rec.log.lock().unwrap()
            );
            self.ex.tick(SystemTime::now());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn finished(&self, id: &str) {
        let k = key(id);
        self.until(&format!("{id} finished"), |r| {
            !r.rec.of(&k, "finished").is_empty()
        });
    }

    fn logs(&self, id: &str, stream: LogStream, offset: u64, max: u64) -> ghorc::proto::LogsResult {
        let args = LogsArgs {
            project: "proj".into(),
            run_id: id.into(),
            stream: Some(stream),
            offset: Some(offset),
            tail_bytes: None,
            max_bytes: Some(max),
        };
        let done = LogState {
            finished: true,
            truncated: false,
        };
        self.ex.read_logs(&args, done).expect("logs")
    }
}

fn tree_args(parent_ms: &str) -> [&str; 6] {
    [
        "tree",
        "--parent-ms",
        parent_ms,
        "--linger-ms",
        "60000",
        "--grandchildren",
    ]
}

fn start_tree(rig: &Rig, id: &str, timeout_s: u64) {
    let mut a = tree_args("60000").to_vec();
    a.push("1");
    let mut l = launch(rig, id, &a);
    l.timeout_s = timeout_s;
    rig.ex.launch(l).expect("launch");
    assert!(
        wait_lines(&pids(rig, id), LONG, |l| count(l, "sleep") >= 1),
        "tree did not grow"
    );
}

/// D3: a cancel kills the child and the grandchild within 2 s, the neighbour attempt lives,
/// the outcome reaches the sink by key, and the slot is reported free.
#[test]
fn cancel_kills_the_tree_and_the_neighbour_lives() {
    let rig = rig("exec-cancel");
    start_tree(&rig, "a", 60);
    start_tree(&rig, "b", 60);
    assert_eq!(rig.rec.of(&key("a"), "running").len(), 1);
    let t0 = Instant::now();
    assert_eq!(
        rig.ex.cancel(&key("a"), Some("stop".into())),
        Cancelled::Won
    );
    assert_eq!(rig.ex.cancel(&key("a"), None), Cancelled::Lost);
    assert_eq!(rig.ex.cancel(&key("nope"), None), Cancelled::Unknown);
    assert_dead_within_2s(&pids(&rig, "a"), t0, 3);
    for rec in records(&pids(&rig, "b")) {
        assert!(alive(&rec), "neighbour process died: {rec:?}");
    }
    rig.finished("a");
    let outcomes = rig.rec.of(&key("a"), "outcome");
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    assert!(outcomes[0].0.contains("Cancelled") && outcomes[0].0.contains("stop"));
    assert_eq!(rig.ex.live_count(), 1);
    assert!(rig.rec.of(&key("b"), "outcome").is_empty());
    assert_eq!(rig.ex.cancel(&key("b"), None), Cancelled::Won);
    rig.finished("b");
    assert_eq!(rig.ex.live_count(), 0);
}

/// A tree runs below normal priority: on a loaded machine its threads wait seconds to die.
const DEAD_WITHIN: Duration = Duration::from_secs(10);

/// D3: the deadline kills the child and the grandchild soon after `timed_out`.
#[test]
fn the_deadline_kills_the_tree() {
    let rig = rig("exec-deadline");
    start_tree(&rig, "d", 2);
    start_tree(&rig, "n", 60);
    rig.until("timed out", |r| !r.rec.of(&key("d"), "outcome").is_empty());
    let (text, at) = rig.rec.of(&key("d"), "outcome")[0].clone();
    assert!(
        text.contains("TimedOut") && text.contains("timeout_s: 2"),
        "{text}"
    );
    assert_dead_within(DEAD_WITHIN, &pids(&rig, "d"), at, 3);
    for rec in records(&pids(&rig, "n")) {
        assert!(alive(&rec), "neighbour process died: {rec:?}");
    }
    assert_eq!(rig.ex.cancel(&key("n"), None), Cancelled::Won);
    rig.finished("n");
}

/// D3 and Q-S1-1: `timeout_s = u64::MAX` is `invalid_request` (the check the core makes
/// before queueing), and an attempt that gets past it anyway has the ceiling as its deadline.
#[test]
fn an_unbounded_timeout_is_refused_or_capped() {
    let e = ghorc::daemon::exec::check_deadlines(u64::MAX, None, run::TIMEOUT_CEILING_S)
        .expect_err("refused");
    assert_eq!(e.code, ghorc::proto::ErrorCode::InvalidRequest);
    let rig = rig("exec-cap");
    let mut l = launch(&rig, "cap", &["sleep", "--ms", "300"]);
    l.timeout_s = u64::MAX;
    rig.ex.launch(l).expect("launch");
    let (at, deadline) = rig.rec.deadlines.lock().unwrap()[0];
    assert_eq!(
        deadline.duration_since(at).unwrap(),
        Duration::from_secs(run::TIMEOUT_CEILING_S)
    );
    rig.finished("cap");
    assert!(
        rig.rec.of(&key("cap"), "outcome")[0]
            .0
            .contains("Succeeded")
    );
}

/// D3: `logs` returns what the stub printed, byte for byte, on both streams, page by page.
#[test]
fn logs_return_the_stub_output_byte_for_byte() {
    let rig = rig("exec-logs");
    rig.ex
        .launch(launch(
            &rig,
            "p",
            &["print", "--every-ms", "1", "--count", "300"],
        ))
        .expect("launch");
    rig.ex
        .launch(launch(&rig, "s", &["spew", "--bytes", "100000"]))
        .expect("launch");
    rig.finished("p");
    rig.finished("s");
    let expected: String = (0..300).map(|i| format!("tick {i}\n")).collect();
    for (id, stream, want) in [
        ("p", LogStream::Stdout, expected.into_bytes()),
        ("p", LogStream::Stderr, Vec::new()),
        ("s", LogStream::Stdout, vec![b'x'; 100_000]),
        ("s", LogStream::Stderr, vec![b'x'; 100_000]),
    ] {
        for max in [1000, 64 * 1024] {
            let (mut got, mut next) = (String::new(), 0);
            loop {
                let r = rig.logs(id, stream, next, max);
                assert_eq!(r.offset, next);
                got.push_str(&r.data);
                next = r.next_offset;
                assert_eq!(r.size, want.len() as u64);
                if r.complete {
                    break;
                }
                assert!(r.next_offset > r.offset);
            }
            assert_eq!(got.as_bytes(), want, "{id} {stream:?} max {max}");
        }
    }
    let tail = ghorc::proto::LogsArgs {
        project: "proj".into(),
        run_id: "p".into(),
        stream: None,
        offset: None,
        tail_bytes: Some(16),
        max_bytes: None,
    };
    let r = rig
        .ex
        .read_logs(
            &tail,
            LogState {
                finished: true,
                truncated: false,
            },
        )
        .unwrap();
    assert_eq!(r.data, "tick 298\ntick 299\n"[2..]);
}

/// Silence and the process count are reported on change, once each; new output ends silence.
#[test]
fn silence_and_process_count_are_reported() {
    let rig = rig("exec-watch");
    let mut l = launch(&rig, "w", &["print", "--every-ms", "2500", "--count", "3"]);
    l.silence_s = 1;
    rig.ex.launch(l).expect("launch");
    rig.finished("w");
    let k = key("w");
    let watches: Vec<String> = rig.rec.of(&k, "watch").into_iter().map(|e| e.0).collect();
    // Output at 0 s, 2.5 s, 5 s: silent from 1 s, resumed at 2.5 s, silent from 3.5 s, ...
    assert!(watches.len() >= 3, "{watches:?}");
    for (i, w) in watches.iter().enumerate() {
        assert_eq!(w.starts_with("watch Silent"), i % 2 == 0, "{watches:?}");
    }
    assert!(watches[1].contains("OutputResumed"));

    let mut p = launch(&rig, "pw", &["procs", "--n", "6", "--linger-ms", "1500"]);
    p.limits.processes_warn = 4;
    rig.ex.launch(p).expect("launch");
    rig.finished("pw");
    let procs: Vec<String> = rig
        .rec
        .of(&key("pw"), "watch")
        .into_iter()
        .map(|e| e.0)
        .collect();
    assert!(
        procs
            .first()
            .is_some_and(|w| w.starts_with("watch ProcessesHigh")),
        "{procs:?}"
    );
}

/// The CPU budget is re-divided as attempts start and end.
#[test]
fn the_cpu_is_divided_between_the_running_attempts() {
    let rig = rig("exec-cpu");
    let mut ids = Vec::new();
    for (i, want) in [(1, 60), (2, 35), (3, 23)] {
        let id = format!("c{i}");
        let mut l = launch(&rig, &id, &["sleep", "--ms", "60000"]);
        l.limits.cpu_max_percent = 60;
        rig.ex.launch(l).expect("launch");
        ids.push(id.clone());
        assert_eq!(rig.ex.cpu_percent(&key(&id)), Some(want));
    }
    let shares: Vec<_> = ids.iter().map(|i| rig.ex.cpu_percent(&key(i))).collect();
    assert_eq!(shares, [Some(23); 3]);
    assert_eq!(rig.ex.cancel(&key("c1"), None), Cancelled::Won);
    rig.finished("c1");
    assert_eq!(rig.ex.cpu_percent(&key("c2")), Some(35));
    assert_eq!(rig.ex.cpu_percent(&key("c1")), None);
    // An attempt's own ceiling is never raised by the share.
    let mut low = launch(&rig, "low", &["sleep", "--ms", "60000"]);
    low.limits.cpu_max_percent = 10;
    rig.ex.launch(low).expect("launch");
    assert_eq!(rig.ex.cpu_percent(&key("low")), Some(10));
    for id in ["c2", "c3", "low"] {
        rig.ex.cancel(&key(id), None);
        rig.finished(id);
    }
}

/// Old logs go (14 days, or the total above the limit); the logs of a live attempt stay.
#[test]
fn old_logs_are_pruned_but_not_those_of_a_live_attempt() {
    let rig = rig("exec-prune");
    rig.ex
        .launch(launch(&rig, "keep", &["sleep", "--ms", "60000"]))
        .expect("launch");
    let runs = rig.root.join("runs");
    let old = runs.join(logs::key_dir_name("proj", "old"));
    std::fs::create_dir_all(&old).unwrap();
    let f = std::fs::File::create(old.join("stdout.log")).unwrap();
    let now = SystemTime::now();
    f.set_modified(now - Duration::from_secs(15 * 86_400))
        .unwrap();
    // Far in the future every log is "old", the live one included.
    let far = now + Duration::from_secs(30 * 86_400);
    let p = rig.ex.prune_logs(far);
    assert_eq!((p.removed, p.failed), (1, 0));
    assert!(!old.exists());
    assert!(runs.join(logs::key_dir_name("proj", "keep")).exists());
    rig.ex.cancel(&key("keep"), None);
    rig.finished("keep");
}

/// A sink that calls `cancel` from `running`, as the doc of `Sink` allows.
struct CancelInRunning {
    inner: Rec,
    ex: std::sync::OnceLock<std::sync::Weak<Executor>>,
    answers: Mutex<Vec<Cancelled>>,
}

impl Sink for CancelInRunning {
    fn running(&self, key: &Key, started: Started, deadline: SystemTime) {
        self.inner.running(key, started, deadline);
        let ex = self.ex.get().and_then(|w| w.upgrade()).expect("executor");
        let got = ex.cancel(key, Some("early".into()));
        self.answers.lock().unwrap().push(got);
    }
    fn outcome(&self, key: &Key, o: &Outcome) -> Result<(), String> {
        self.inner.outcome(key, o)
    }
    fn watch(&self, key: &Key, w: Watch) {
        self.inner.watch(key, w);
    }
    fn finished(&self, key: &Key, s: &Snapshot) {
        self.inner.finished(key, s);
    }
}

/// P1-1: a `cancel` from `Sink::running`, before `run::start` has returned, is answered `Won`
/// (not `Unknown`) and carried out the moment the start returns: the tree is dead within 10 s
/// and the outcome is `cancelled`. Twenty times over.
#[test]
fn a_cancel_from_running_is_not_lost() {
    let root = dir("exec-early");
    let sink = Arc::new(CancelInRunning {
        inner: Rec::default(),
        ex: std::sync::OnceLock::new(),
        answers: Mutex::new(Vec::new()),
    });
    let ex = Arc::new(Executor::new(Config::new(root.join("runs")), sink.clone()));
    sink.ex.set(Arc::downgrade(&ex)).unwrap();
    for i in 0..20 {
        let id = format!("e{i}");
        let rig = Rig {
            ex: ex.clone(),
            rec: Arc::new(Rec::default()),
            root: root.clone(),
        };
        let mut a = tree_args("60000").to_vec();
        a.push("1");
        let t0 = Instant::now();
        ex.launch(launch(&rig, &id, &a)).expect("launch");
        assert_eq!(
            sink.answers.lock().unwrap().last(),
            Some(&Cancelled::Won),
            "{id}"
        );
        let k = key(&id);
        let end = Instant::now() + LONG;
        while sink.inner.of(&k, "finished").is_empty() {
            assert!(Instant::now() < end, "{id}: {:?}", sink.inner.log.lock());
            ex.tick(SystemTime::now());
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(t0.elapsed() < 2 * DEAD_WITHIN, "{id}");
        let outcomes = sink.inner.of(&k, "outcome");
        assert_eq!(outcomes.len(), 1, "{id}: {outcomes:?}");
        assert!(
            outcomes[0].0.contains("Cancelled") && outcomes[0].0.contains("early"),
            "{id}: {outcomes:?}"
        );
        assert!(outcomes[0].1.duration_since(t0) < DEAD_WITHIN, "{id}");
        assert_dead_within(DEAD_WITHIN, &pids(&rig, &id), outcomes[0].1, 0);
        // The slot is free and the key is unknown again.
        assert_eq!(ex.cancel(&k, None), Cancelled::Unknown);
    }
    assert_eq!(ex.live_count(), 0);
}

/// P2-1: a second `launch` of a key the executor holds is refused; the first attempt, its
/// slot and its log are untouched, and the sink hears nothing of the refusal.
#[test]
fn a_key_is_launched_once() {
    let rig = rig("exec-twice");
    rig.ex
        .launch(launch(
            &rig,
            "dup",
            &["print", "--every-ms", "20", "--count", "30"],
        ))
        .expect("launch");
    rig.ex
        .launch(launch(&rig, "dup", &["sleep", "--ms", "60000"]))
        .expect_err("refused");
    assert_eq!(rig.ex.live_count(), 1);
    assert_eq!(rig.rec.of(&key("dup"), "running").len(), 1);
    rig.finished("dup");
    let outcomes = rig.rec.of(&key("dup"), "outcome");
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    assert!(outcomes[0].0.contains("Succeeded"), "{outcomes:?}");
    assert_eq!(rig.rec.of(&key("dup"), "finished").len(), 1);
    assert_eq!(rig.ex.live_count(), 0);
    // The log was not truncated by the refused launch: it begins with the first tick.
    let log = rig.logs("dup", LogStream::Stdout, 0, 1000).data;
    assert!(
        log.starts_with("tick 0\n") && log.contains("tick 29\n"),
        "{log}"
    );
}
