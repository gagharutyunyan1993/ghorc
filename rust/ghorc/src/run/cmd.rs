//! What a run executes: the program file and the environment (`docs/v2/protocol.md` 5.1, 5.2).
//! The checks of `submit` (names, sizes) come before and are not repeated here.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::proto::{
    ENV_ANTHROPIC_PREFIX, ENV_BASE, ENV_GHORC_PREFIX, EnvSpec, StartFailure, env_name_ok,
};

/// Complete environment of a process as name/value pairs, sorted by upper-case name.
pub type EnvVars = Vec<(String, String)>;

fn has_prefix(name: &str, prefix: &str) -> bool {
    name.len() >= prefix.len()
        && name.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// Builds the environment of a run (section 5.2) from the daemon environment `daemon`:
/// the base E3, then `inherit` (a trailing `*` matches a prefix), then `set`, then
/// `GHORC_RUN_ID` and `GHORC_PROJECT`. Names compare without regard to ASCII case; a later
/// step overrides an earlier one. `ANTHROPIC*` passes only by its full name in `inherit` or
/// `set` with `allow_anthropic`, never through a prefix; `GHORC_*` never comes from outside.
pub fn build_env(
    spec: Option<&EnvSpec>,
    project: &str,
    run_id: &str,
    daemon: &[(String, String)],
) -> EnvVars {
    let mut env: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut put = |name: &str, value: &str| {
        env.insert(
            name.to_ascii_uppercase(),
            (name.to_string(), value.to_string()),
        );
    };
    let lookup = |name: &str| daemon.iter().find(|(k, _)| k.eq_ignore_ascii_case(name));
    for name in ENV_BASE {
        if let Some((_, v)) = lookup(name) {
            put(name, v);
        }
    }
    let empty = EnvSpec::default();
    let spec = spec.unwrap_or(&empty);
    let allow = spec.allow_anthropic == Some(true);
    let outside_ok = |name: &str| {
        env_name_ok(name)
            && !has_prefix(name, ENV_GHORC_PREFIX)
            && (allow || !has_prefix(name, ENV_ANTHROPIC_PREFIX))
    };
    for pattern in &spec.inherit {
        match pattern.strip_suffix('*') {
            Some(prefix) => {
                for (k, v) in daemon {
                    if has_prefix(k, prefix)
                        && !has_prefix(k, ENV_ANTHROPIC_PREFIX)
                        && outside_ok(k)
                    {
                        put(k, v);
                    }
                }
            }
            None if outside_ok(pattern) => {
                if let Some((k, v)) = lookup(pattern) {
                    put(k, v);
                }
            }
            None => {}
        }
    }
    for (k, v) in &spec.set {
        if outside_ok(k) {
            put(k, v);
        }
    }
    put("GHORC_RUN_ID", run_id);
    put("GHORC_PROJECT", project);
    env.into_values().collect()
}

/// Finds the file `program` (`cmd[0]`) names (section 5.1): an absolute path as is, a bare
/// name in the `PATH` of the run environment `env` (not the daemon's), `<name>.exe` when the
/// name has no extension. The result uses backslashes: `CreateProcess` does not take forward
/// ones in the program path. Only an `.exe` is taken (`BatchFile` for anything else), by its
/// name as written and as the file system names it: `CreateProcess` would run a `.cmd` or
/// `.bat` through `cmd.exe` by its own parsing rules, `x.cmd.` and `x.cmd::$DATA` too.
pub fn resolve_program(program: &str, env: &[(String, String)]) -> Result<PathBuf, StartFailure> {
    let program = program.replace('/', "\\");
    let found = if program.contains(['\\', ':']) {
        let path = PathBuf::from(&program);
        (path.is_absolute() && path.is_file()).then_some(path)
    } else if program.is_empty() || program == "." || program == ".." {
        None
    } else {
        let name = match Path::new(&program).extension() {
            Some(_) => program.clone(),
            None => format!("{program}.exe"),
        };
        let path_var = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map_or("", |(_, v)| v.as_str());
        path_var
            .split(';')
            .map(|dir| PathBuf::from(dir.trim().trim_matches('"').replace('/', "\\")))
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(&name))
            .find(|p| p.is_file())
    };
    let path = found.ok_or(StartFailure::ProgramNotFound)?;
    if !super::pin::is_program(&path) {
        return Err(StartFailure::BatchFile);
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(v: &[(&str, &str)]) -> Vec<(String, String)> {
        v.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn names(env: &EnvVars) -> Vec<&str> {
        env.iter().map(|(k, _)| k.as_str()).collect()
    }

    #[test]
    fn env_base_inherit_set_and_ghorc() {
        let daemon = pairs(&[
            ("SystemRoot", "C:\\Windows"),
            ("Path", "C:\\bin"),
            ("ComSpec", "cmd"),
            ("DEMO_A", "1"),
            ("demo_b", "2"),
            ("ANTHROPIC_API_KEY", "secret"),
            ("DEMOX", "no"),
            ("GHORC_RUN_ID", "spoof"),
            ("=C:", "C:\\"),
        ]);
        let spec = EnvSpec {
            inherit: vec![
                "DEMO_*".into(),
                "comspec".into(),
                "MISSING".into(),
                "A*".into(),
                "G*".into(),
            ],
            set: [("path".to_string(), "D:\\x".to_string())].into(),
            allow_anthropic: None,
        };
        let env = build_env(Some(&spec), "p", "r1", &daemon);
        assert_eq!(
            names(&env),
            [
                "ComSpec",
                "DEMO_A",
                "demo_b",
                "GHORC_PROJECT",
                "GHORC_RUN_ID",
                "path",
                "SystemRoot"
            ]
        );
        let get = |n: &str| env.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        assert_eq!(get("path"), Some("D:\\x"));
        assert_eq!(get("GHORC_RUN_ID"), Some("r1"));
    }

    #[test]
    fn anthropic_only_by_full_name_with_allow() {
        let daemon = pairs(&[("ANTHROPIC_API_KEY", "k"), ("ANTHROPIC_X", "x")]);
        let mut spec = EnvSpec {
            inherit: vec!["ANTHROPIC_API_KEY".into(), "ANTHROPIC*".into()],
            set: [("anthropic_base_url".to_string(), "u".to_string())].into(),
            allow_anthropic: None,
        };
        assert_eq!(
            names(&build_env(Some(&spec), "p", "r", &daemon)),
            ["GHORC_PROJECT", "GHORC_RUN_ID"]
        );
        spec.allow_anthropic = Some(true);
        assert_eq!(
            names(&build_env(Some(&spec), "p", "r", &daemon)),
            [
                "ANTHROPIC_API_KEY",
                "anthropic_base_url",
                "GHORC_PROJECT",
                "GHORC_RUN_ID"
            ]
        );
    }

    #[test]
    fn program_lookup() {
        let dir = std::env::temp_dir().join(format!("ghorc-resolve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for f in [
            "tool.exe", "tool.cmd", "x.bat", "x.cmd", "x.exe", "data.txt",
        ] {
            std::fs::write(dir.join(f), b"").unwrap();
        }
        let d = dir.to_string_lossy().to_string();
        let env = pairs(&[("PATH", &format!("relative;\"{d}\""))]);
        assert_eq!(resolve_program("tool", &env), Ok(dir.join("tool.exe")));
        assert_eq!(
            resolve_program("tool.cmd", &env),
            Err(StartFailure::BatchFile)
        );
        assert_eq!(resolve_program("x.exe", &env), Ok(dir.join("x.exe")));
        // Only an `.exe`, and by the name of the file that would be opened.
        let full = |name: &str| format!("{d}\\{name}");
        for name in [
            "data.txt",
            "x.bat",
            "x.cmd.",
            "x.cmd ",
            "x.exe.",
            "x.exe::$DATA",
        ] {
            assert_eq!(
                resolve_program(&full(name), &[]),
                Err(StartFailure::BatchFile),
                "{name}"
            );
        }
        let upper = full("TOOL.EXE");
        assert_eq!(resolve_program(&upper, &[]), Ok(PathBuf::from(&upper)));
        assert_eq!(
            resolve_program("nope", &env),
            Err(StartFailure::ProgramNotFound)
        );
        assert_eq!(
            resolve_program("tool", &[]),
            Err(StartFailure::ProgramNotFound)
        );
        let fwd = format!("{}/tool.exe", d.replace('\\', "/"));
        assert_eq!(resolve_program(&fwd, &[]), Ok(dir.join("tool.exe")));
        assert_eq!(
            resolve_program(&format!("{d}\\TOOL.CMD"), &[]),
            Err(StartFailure::BatchFile)
        );
        assert_eq!(
            resolve_program("sub\\tool.exe", &env),
            Err(StartFailure::ProgramNotFound)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
