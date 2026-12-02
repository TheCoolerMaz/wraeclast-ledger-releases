//! Build-aware trade: Path of Building (PoE2) runs headless as a sidecar process
//! (`luajit run.lua sidecar.lua`, both embedded here and written to `<data dir>/pob/`) and
//! scores fetched trade listings against the user's build. Local only: nothing here touches
//! the network. The protocol (JSON lines, responses prefixed `\x1eWL `) is documented in
//! `src-tauri/pob/sidecar.lua`.
//!
//! The build used is the active character's active tree variant (`characters.rs`).
//!
//! The passive tree (Tree tab: export for drawing, optimiser) runs in a second sidecar process
//! of the same script, so a long optimise doesn't hold up Trade scoring. See `pob/tree.lua`.

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

const RUN_LUA: &str = include_str!("../pob/run.lua");
const SIDECAR_LUA: &str = include_str!("../pob/sidecar.lua");
const TREE_LUA: &str = include_str!("../pob/tree.lua");
const TREEOPT_LUA: &str = include_str!("../pob/treeopt.lua");
const PLANS_LUA: &str = include_str!("../pob/plans.lua");
const FINDBEST_LUA: &str = include_str!("../pob/findbest.lua");
const GEMS_LUA: &str = include_str!("../pob/gems.lua");
const PREFIX: &str = "\x1eWL ";
/// Progress lines an optimise sends before its response.
const PROGRESS_PREFIX: &str = "\x1eWP ";
/// A tree optimise asking for cut sets to be regrown by workers (`dispatch` in sidecar.lua).
const TASK_PREFIX: &str = "\x1eWT ";
/// PoB startup (~1.3 s) and a build load; a large build can take a few seconds.
const START_TIMEOUT: Duration = Duration::from_secs(60);
/// Lines of a sidecar's stderr kept for its "PoB exited" error.
const STDERR_KEEP: usize = 40;
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// Ten listings × a few slots at ~1–3 ms each; generous for a full build.
const SCORE_TIMEOUT: Duration = Duration::from_secs(20);
/// The tree export (all nodes and edges).
const TREE_TIMEOUT: Duration = Duration::from_secs(30);
/// A plan command: a template builds ten items and reloads the result.
const TEMPLATE_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest gap between an optimise's progress lines (sent every ~0.5 s while it works).
const OPTIMISE_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// One stat the UI can sort by (PoB's power stat list + resistances).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatDef {
    pub stat: String,
    pub label: String,
    #[serde(default)]
    pub lower_better: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SlotItem {
    pub slot: String,
    pub name: String,
    /// Rare / unique name (without the base).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// normal | magic | rare | unique (relics count as unique).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rarity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ilvl: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corrupted: Option<bool>,
    /// Weapon set (1 / 2) for weapon slots and their jewel sockets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<u8>,
    /// A tree jewel socket whose node isn't allocated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inactive: Option<bool>,
    /// PoB's tooltip mod lines, rolls applied.
    #[serde(default)]
    pub lines: Vec<ModLine>,
    /// The item as the game's plain Ctrl+C text (the Character tab's Ctrl+C copies it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModLine {
    pub t: String,
    /// enchant | rune | implicit | explicit | fractured | desecrated | crafted | mutated
    pub k: String,
    /// PoB doesn't parse the line (it has no effect on the stats).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported: Option<bool>,
}

fn one() -> u8 {
    1
}

/// What the loaded build is, and its stats with the equipped items.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BuildSummary {
    pub class: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u32>,
    #[serde(default)]
    pub nodes: u32,
    /// The allocated passives (Character tab "what changes": notables and keystones by name).
    #[serde(default)]
    pub passives: Vec<Passive>,
    pub main_skill: Option<String>,
    /// PoB's own main skill when it had no DPS and the strongest usable skill (`main_skill`) took
    /// over in the loaded build (sidecar `strongestMain`); None when PoB's is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pob_main_skill: Option<String>,
    /// The character's chosen DPS skill is the main skill (found in the build).
    #[serde(default)]
    pub dps_skill_chosen: bool,
    /// The chosen DPS skill isn't in the build (or can't be used): PoB's / the strongest counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dps_skill_missing: Option<String>,
    /// Enabled skill groups with gems, for the "DPS skill" picker.
    #[serde(default)]
    pub skill_groups: Vec<SkillGroup>,
    #[serde(default)]
    pub items: Vec<SlotItem>,
    /// The weapon set PoB calculates with (1 / 2).
    #[serde(default = "one")]
    pub weapon_set: u8,
    /// "FullDPS" when a skill is ticked "Include in Full DPS", else "CombinedDPS".
    pub dps_stat: String,
    #[serde(default)]
    pub stats: Vec<StatDef>,
    /// Equipped output per stat (finite values only).
    #[serde(default)]
    pub base: HashMap<String, f64>,
    /// Enabled skill groups whose gems need a higher character level than the build's (usually
    /// another character's skills kept by PoB's import).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unusable_skills: Vec<UnusableSkill>,
}

/// An allocated passive (sidecar `summary`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Passive {
    pub id: u32,
    pub name: String,
    /// "keystone" | "notable" | "small".
    pub kind: String,
    /// An ascendancy node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asc: Option<bool>,
}

/// A skill group of the build (sidecar `skillGroups`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct SkillGroup {
    pub index: u32,
    pub label: String,
    /// The character level its gems need, when above the build's.
    #[serde(default)]
    pub needs_level: Option<u32>,
    /// The main skill of the loaded build.
    #[serde(default)]
    pub main: Option<bool>,
    /// What grants a skill that isn't a gem: an item's name, a passive, the weapon's default attack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default)]
    pub gems: Vec<SkillGem>,
}

/// A gem of a skill group (sidecar `groupGems`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct SkillGem {
    pub name: String,
    #[serde(default)]
    pub level: Option<u32>,
    #[serde(default)]
    pub quality: Option<u32>,
    /// A support gem.
    #[serde(default)]
    pub support: Option<bool>,
    /// Switched off in PoB.
    #[serde(default)]
    pub disabled: Option<bool>,
    /// A gem PoB's data doesn't have.
    #[serde(default)]
    pub unknown: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnusableSkill {
    pub label: String,
    pub needs_level: u32,
}

/// The build's output with the item in one slot.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SlotScore {
    pub slot: String,
    /// Name of the item it replaces (none = empty slot).
    pub replaces: Option<String>,
    #[serde(default)]
    pub stats: HashMap<String, f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScoreResult {
    pub id: String,
    /// The PoB item text the listing became (for checking the conversion).
    pub text: Option<String>,
    #[serde(default)]
    pub slots: Vec<SlotScore>,
    /// Why it wasn't scored (no slot in this build, unknown base, PoB error).
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Status {
    /// luajit or the PoB source missing.
    pub problem: Option<String>,
    pub build: Option<BuildSummary>,
    /// A saved build that didn't load (corrupt file, PoB error).
    pub error: Option<String>,
    /// The active character (its build is `build`).
    pub character: Option<crate::characters::View>,
}

// ---- files

pub fn dir() -> PathBuf {
    crate::data_dir("pob")
}

/// The distribution build's own PoB and luajit (`scripts/pob-bundle.sh`, a Tauri resource): `src/`,
/// `runtime/lua/`, `bin/luajit[.exe]`. Set at startup when the app has one.
static BUNDLED: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Uses `dir` (the app's `pob` resource) for PoB and luajit, if it holds them.
pub fn use_bundle(dir: PathBuf) {
    if dir.join("src").join("HeadlessWrapper.lua").is_file() {
        let _ = BUNDLED.set(dir);
    }
}

/// PoB source checkout: $WL_POB_SRC, else the bundled one, else ~/Games/PathOfBuilding-PoE2-src.
pub fn pob_src() -> PathBuf {
    std::env::var_os("WL_POB_SRC")
        .map(PathBuf::from)
        .or_else(|| BUNDLED.get().cloned())
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_default()
                .join("Games")
                .join("PathOfBuilding-PoE2-src")
        })
}

const LUAJIT: &str = if cfg!(windows) { "luajit.exe" } else { "luajit" };

/// The bundled luajit, else the first on PATH.
fn luajit() -> Option<PathBuf> {
    BUNDLED
        .get()
        .map(|d| d.join("bin").join(LUAJIT))
        .filter(|p| p.is_file())
        .or_else(|| {
            std::env::var_os("PATH")
                .into_iter()
                .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
                .map(|d| d.join(LUAJIT))
                .find(|p| p.is_file())
        })
}

/// Why the sidecar can't run here, if it can't.
pub fn setup_problem() -> Option<String> {
    if luajit().is_none() {
        return Some(
            if cfg!(windows) {
                "luajit.exe isn't on PATH"
            } else {
                "luajit isn't installed (Arch: pacman -S luajit; Debian / Ubuntu: apt install luajit)"
            }
            .into(),
        );
    }
    let src = pob_src();
    if !src.join("src").join("HeadlessWrapper.lua").is_file() {
        return Some(format!(
            "Path of Building (PoE2) source not found at {} (set WL_POB_SRC)",
            src.display()
        ));
    }
    None
}

// ---- process

/// A response line's JSON, if the line is one (PoB prints other text to stdout too).
fn response_json(line: &str) -> Option<&str> {
    line.strip_prefix(PREFIX)
}

enum Line {
    Response(String),
    Progress(String),
    Task(String),
}

fn classify(line: &str) -> Option<Line> {
    if let Some(j) = response_json(line) {
        Some(Line::Response(j.to_string()))
    } else if let Some(j) = line.strip_prefix(TASK_PREFIX) {
        Some(Line::Task(j.to_string()))
    } else {
        line.strip_prefix(PROGRESS_PREFIX)
            .map(|j| Line::Progress(j.to_string()))
    }
}

/// Address space a sidecar may take (`WL_POB_MEM_MB` overrides): past it an allocation fails, the
/// request returns "PoB: not enough memory" and the sidecar is started again on the next one. Without
/// it a runaway (e.g. a tree optimise's attribute-node copies, 20+ GB) can exhaust memory until the
/// kernel's OOM killer ends it and other programs with it. A normal run peaks at 0.4–1.1 GB.
const SIDECAR_MEM_MB: u64 = 4096;

fn mem_limit_bytes() -> u64 {
    std::env::var("WL_POB_MEM_MB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(SIDECAR_MEM_MB)
        << 20
}

#[cfg(unix)]
fn limit_memory(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    let bytes = mem_limit_bytes() as libc::rlim_t;
    // SAFETY: setrlimit is async-signal-safe, the only call between fork and exec
    unsafe {
        cmd.pre_exec(move || {
            let l = libc::rlimit {
                rlim_cur: bytes,
                rlim_max: bytes,
            };
            if libc::setrlimit(libc::RLIMIT_AS, &l) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(not(unix))]
fn limit_memory(_: &mut Command) {}

/// Windows: luajit.exe is a console program, so each sidecar (the tree optimiser starts several) would
/// open a console window, and closing one would kill that PoB ("PoB exited"). CREATE_NO_WINDOW.
#[cfg(windows)]
fn no_console(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}
#[cfg(not(windows))]
fn no_console(_: &mut Command) {}

/// Windows: the same ceiling through a job object (the process's committed memory; an allocation past
/// it fails, as under RLIMIT_AS). The job also ends the sidecar when the app goes away (kill on close).
#[cfg(windows)]
mod job {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    pub struct Job(HANDLE);
    // a kernel handle: usable from any thread
    unsafe impl Send for Job {}
    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    pub fn limit(child: &std::process::Child, bytes: u64) -> Option<Job> {
        // SAFETY: plain Win32 calls on a handle we own and the child's process handle
        unsafe {
            let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if h.is_null() {
                return None;
            }
            let job = Job(h);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            info.ProcessMemoryLimit = bytes as usize;
            let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
            if SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size,
            ) == 0
            {
                return None;
            }
            if AssignProcessToJobObject(h, child.as_raw_handle() as HANDLE) == 0 {
                return None;
            }
            Some(job)
        }
    }
}

/// A sidecar script, written only when it differs and then by rename: tree optimise workers start
/// several sidecars at once, and a plain write (truncate, then fill) can let one read a half-written
/// file and fail to start.
fn write_script(path: &Path, text: &str) -> Result<()> {
    if std::fs::read_to_string(path).is_ok_and(|old| old == text) {
        return Ok(());
    }
    let tmp = path.with_extension(
        format!("{}.{:?}.tmp", std::process::id(), std::thread::current().id()).replace(['(', ')'], ""),
    );
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

struct Sidecar {
    child: Child,
    /// Shared so a stop can be written while a request waits (tree optimise).
    stdin: Arc<Mutex<ChildStdin>>,
    rx: Receiver<Line>,
    /// The last lines of its stderr (`STDERR_KEEP`).
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    /// The code currently loaded in PoB and its summary.
    /// The code (and DPS skill) loaded last, with its summary: loading it again is free.
    loaded: Option<(String, BuildSummary)>,
    /// Windows' memory ceiling (dropped after the child, below).
    #[cfg(windows)]
    _job: Option<job::Job>,
}

impl Sidecar {
    fn spawn() -> Result<Self> {
        if let Some(p) = setup_problem() {
            bail!(p);
        }
        let dir = dir();
        std::fs::create_dir_all(&dir)?;
        let (run, side) = (dir.join("run.lua"), dir.join("sidecar.lua"));
        write_script(&run, RUN_LUA)?;
        write_script(&side, SIDECAR_LUA)?;
        write_script(&dir.join("tree.lua"), TREE_LUA)?;
        write_script(&dir.join("treeopt.lua"), TREEOPT_LUA)?;
        write_script(&dir.join("plans.lua"), PLANS_LUA)?;
        write_script(&dir.join("findbest.lua"), FINDBEST_LUA)?;
        write_script(&dir.join("gems.lua"), GEMS_LUA)?;
        let mut cmd = Command::new(luajit().ok_or_else(|| anyhow!("luajit not found"))?);
        cmd.arg(&run)
            .arg(&side)
            .current_dir(pob_src().join("src"))
            .env("LUA_PATH", "../runtime/lua/?.lua;../runtime/lua/?/init.lua;./?.lua;;")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        limit_memory(&mut cmd);
        no_console(&mut cmd);
        let mut child = cmd.spawn().context("start luajit")?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        // the last lines PoB / luajit wrote to stderr (a Lua error's message and traceback), for "PoB exited"
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
        if let Some(err) = child.stderr.take() {
            let tail = stderr_tail.clone();
            std::thread::spawn(move || {
                let mut r = BufReader::new(err);
                let mut buf = Vec::new();
                while r.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
                    let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                    if !line.is_empty() {
                        let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                        if t.len() == STDERR_KEEP {
                            t.pop_front();
                        }
                        t.push_back(line);
                    }
                    buf.clear();
                }
            });
        }
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            // PoB's own output isn't always UTF-8; read bytes and skip what isn't ours.
            let mut r = BufReader::new(stdout);
            let mut buf = Vec::new();
            while r.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
                let line = String::from_utf8_lossy(&buf);
                if let Some(l) = classify(line.trim_end())
                    && tx.send(l).is_err()
                {
                    break;
                }
                buf.clear();
            }
        });
        #[cfg(windows)]
        let job = job::limit(&child, mem_limit_bytes());
        let mut s = Sidecar {
            child,
            stdin: Arc::new(Mutex::new(stdin)),
            rx,
            stderr_tail,
            loaded: None,
            #[cfg(windows)]
            _job: job,
        };
        let ready = s.read(START_TIMEOUT)?;
        if ready.get("ready").and_then(Value::as_bool) != Some(true) {
            bail!("PoB sidecar didn't start: {ready}");
        }
        Ok(s)
    }

    /// The next response; progress lines before it go to `on_progress`, and `timeout` is the
    /// longest wait for any line.
    fn read_with(&mut self, timeout: Duration, on_progress: &mut dyn FnMut(Value)) -> Result<Value> {
        self.read_with_tasks(timeout, on_progress, &mut |_| {})
    }

    /// `read_with`, task lines (a tree optimise's cut sets for workers) going to `on_task`.
    fn read_with_tasks(
        &mut self,
        timeout: Duration,
        on_progress: &mut dyn FnMut(Value),
        on_task: &mut dyn FnMut(&str),
    ) -> Result<Value> {
        loop {
            match self.rx.recv_timeout(timeout) {
                Ok(Line::Response(line)) => return serde_json::from_str(&line).context("decode PoB response"),
                Ok(Line::Task(line)) => on_task(&line),
                Ok(Line::Progress(line)) => {
                    // a heartbeat only shows the sidecar is alive (waiting on its workers)
                    if let Ok(v) = serde_json::from_str::<Value>(&line)
                        && v.get("heartbeat").is_none()
                    {
                        on_progress(v.get("progress").cloned().unwrap_or(v));
                    }
                }
                Err(RecvTimeoutError::Timeout) => bail!("PoB took longer than {} s", timeout.as_secs()),
                Err(RecvTimeoutError::Disconnected) => bail!("PoB exited{}", self.exit_detail()),
            }
        }
    }

    /// Why the process ended, as far as it says: its exit code and the last lines of stderr.
    fn exit_detail(&mut self) -> String {
        // stdout closed first; give the process and the stderr reader a moment to finish
        let mut code = None;
        for _ in 0..20 {
            if let Ok(Some(st)) = self.child.try_wait() {
                code = st.code();
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        std::thread::sleep(Duration::from_millis(50));
        let tail = self.stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = String::new();
        if let Some(c) = code {
            out.push_str(&format!(" (exit code {c})"));
        }
        // a Lua error is "luajit: file:line: message" followed by "stack traceback:"; keep the message
        let msg: Vec<&str> = tail
            .iter()
            .map(String::as_str)
            .take_while(|l| !l.starts_with("stack traceback"))
            .collect();
        let msg = if msg.is_empty() {
            tail.iter().map(String::as_str).collect::<Vec<_>>()
        } else {
            msg
        };
        let msg = msg.iter().rev().take(3).rev().copied().collect::<Vec<_>>().join(" | ");
        if !msg.is_empty() {
            out.push_str(": ");
            out.push_str(&msg.chars().take(400).collect::<String>());
        }
        out
    }

    fn read(&mut self, timeout: Duration) -> Result<Value> {
        self.read_with(timeout, &mut |_| {})
    }

    fn write(&self, req: &Value) -> Result<()> {
        let mut w = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        writeln!(w, "{req}").context("write to PoB")?;
        w.flush().context("write to PoB")
    }

    fn request(&mut self, req: &Value, timeout: Duration) -> Result<Value> {
        self.request_with(req, timeout, &mut |_| {})
    }

    fn request_with(&mut self, req: &Value, timeout: Duration, on_progress: &mut dyn FnMut(Value)) -> Result<Value> {
        self.write(req)?;
        let v = self.read_with(timeout, on_progress);
        let v = v?;
        if v.get("ok").and_then(Value::as_bool) != Some(true) {
            bail!("{}", v.get("error").and_then(Value::as_str).unwrap_or("PoB error"));
        }
        Ok(v)
    }

    fn load(&mut self, code: &str) -> Result<BuildSummary> {
        self.load_as(code, None)
    }

    /// Loads `code` with `skill` (a skill group's label: the character's chosen DPS skill) as the
    /// main skill when the build has it usable; else PoB's, or the strongest when PoB's has no DPS.
    fn load_as(&mut self, code: &str, skill: Option<&str>) -> Result<BuildSummary> {
        let code = code.trim();
        let cache_key = load_key(code, skill);
        if let Some((c, s)) = &self.loaded
            && *c == cache_key
        {
            return Ok(s.clone());
        }
        self.loaded = None;
        let v = self.request(
            &json!({ "cmd": "load", "code": code, "dps_skill": skill }),
            LOAD_TIMEOUT,
        )?;
        let s: BuildSummary =
            serde_json::from_value(v.get("build").cloned().unwrap_or_default()).context("decode build summary")?;
        SUMMARIES.put(cache_key.clone(), s.clone());
        self.loaded = Some((cache_key, s.clone()));
        Ok(s)
    }
}

// ---- kept results

/// Results that depend only on the build code (and the DPS skill it's loaded with), kept so the
/// active build isn't loaded again and again: the sidecars hold one build at a
/// time, and the Character tab asks the same things of a few builds (the rail's stops on each rename
/// or save, the Tree view's base tree, Skills' DPS per skill and gem advice). The last `cap` asked
/// for, the full key compared. Nothing that changes or depends on what a sidecar holds is kept:
/// commands run on a loaded build (scoring, optimise, apply …) load it first (`Sidecar::loaded`).
struct Kept<T> {
    cap: usize,
    list: Mutex<std::collections::VecDeque<(String, T)>>,
}

impl<T: Clone> Kept<T> {
    const fn new(cap: usize) -> Self {
        Kept {
            cap,
            list: Mutex::new(std::collections::VecDeque::new()),
        }
    }

    fn get(&self, key: &str) -> Option<T> {
        let mut l = self.list.lock().unwrap_or_else(|e| e.into_inner());
        let i = l.iter().position(|(k, _)| k == key)?;
        let e = l.remove(i)?;
        let v = e.1.clone();
        l.push_front(e);
        Some(v)
    }

    fn put(&self, key: String, v: T) {
        let mut l = self.list.lock().unwrap_or_else(|e| e.into_inner());
        l.retain(|(k, _)| *k != key);
        l.push_front((key, v));
        l.truncate(self.cap);
    }

    /// The kept answer, else `f`'s (kept when it worked).
    fn or_else(&self, key: String, f: impl FnOnce() -> Result<T>) -> Result<T> {
        if let Some(v) = self.get(&key) {
            return Ok(v);
        }
        let v = f()?;
        self.put(key, v.clone());
        Ok(v)
    }
}

/// Build summaries by `load_key`: every load's, and each plan command's new build.
static SUMMARIES: Kept<BuildSummary> = Kept::new(32);
/// `variant_of` by code.
static VARIANTS: Kept<TreeVariant> = Kept::new(32);
/// `apply_tree` by base and tree.
static APPLIED: Kept<(String, Vec<u32>)> = Kept::new(32);
/// `set_level` by code and level.
static LEVELLED: Kept<Built> = Kept::new(32);
/// Per build ("<cmd>\0" + `load_key`): `tree_skills`, gem advice, the tree's per-build part.
static OUTPUTS: Kept<Value> = Kept::new(32);
/// The tree's static part by tree version (`tree.lua` export).
static TREE_STATIC: Kept<Value> = Kept::new(4);

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.write(&json!({ "cmd": "quit" }));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

type Slot = LazyLock<Mutex<Option<Sidecar>>>;
/// Build summary and Trade scoring.
static SIDECAR: Slot = LazyLock::new(Default::default);
/// Tree tab: export and optimise.
static TREE_SIDECAR: Slot = LazyLock::new(Default::default);
/// The tree sidecar's stdin while an optimise runs (for `tree_stop`).
static TREE_STOP: LazyLock<Mutex<Option<Arc<Mutex<ChildStdin>>>>> = LazyLock::new(Default::default);
/// A Stop that came while the run was still loading its build (no stdin to write to yet): sent as
/// soon as the run starts, so it isn't lost and the run doesn't go to the end.
static TREE_STOP_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Its workers' stdins: a stop ends their regrows too, so the main run gets its batch back at once.
static TREE_WORKER_STOPS: LazyLock<Mutex<Vec<Arc<Mutex<ChildStdin>>>>> = LazyLock::new(Default::default);

fn lock(slot: &'static Slot) -> MutexGuard<'static, Option<Sidecar>> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}

/// Runs `f` on a live sidecar (started on first use); a failed request drops the process so the
/// next call starts a fresh one (a crash or timeout leaves PoB in an unknown state).
fn with_sidecar<T>(f: impl FnOnce(&mut Sidecar) -> Result<T>) -> Result<T> {
    with_slot(&SIDECAR, f)
}

/// The tree sidecar is stopped after this long unused: it holds ~300–465 MB for good once started
/// (Lua's heap returns little to the system), while the game may want the memory; starting it again
/// costs ~1.2 s and a load, and kept results (`Kept`) answer most views without it.
const TREE_IDLE: std::time::Duration = std::time::Duration::from_secs(600);
static TREE_LAST_USE: LazyLock<Mutex<std::time::Instant>> = LazyLock::new(|| Mutex::new(std::time::Instant::now()));

/// Starts (once) the thread that stops the idle tree sidecar. It checks every minute and only takes a
/// slot nothing holds (`try_lock`: never during a run).
fn watch_tree_idle() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        std::thread::spawn(|| {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(60));
                stop_tree_if_idle(TREE_IDLE);
            }
        });
    });
}

/// Stops the tree sidecar when unused for `idle` and nothing holds it; true when it stopped one.
fn stop_tree_if_idle(idle: std::time::Duration) -> bool {
    let unused = || TREE_LAST_USE.lock().map(|t| t.elapsed() >= idle).unwrap_or(false);
    if unused()
        && let Ok(mut g) = TREE_SIDECAR.try_lock()
        // checked again under the slot's lock: a call may have just finished
        && g.is_some()
        && unused()
    {
        *g = None;
        return true;
    }
    false
}

fn with_slot<T>(slot: &'static Slot, f: impl FnOnce(&mut Sidecar) -> Result<T>) -> Result<T> {
    let tree = std::ptr::eq(slot, &TREE_SIDECAR);
    if tree {
        watch_tree_idle();
    }
    let mut g = lock(slot);
    if g.as_mut().is_none_or(|s| s.child.try_wait().ok().flatten().is_some()) {
        *g = Some(Sidecar::spawn()?);
    }
    let r = f(g.as_mut().expect("sidecar"));
    if let Err(e) = &r {
        let m = format!("{e:#}");
        // A crash, timeout or the memory ceiling leaves PoB in an unknown state: a new process. Any
        // other error may have struck between a tree change and its undo (an optimise's final apply,
        // a skills switch): the build is loaded again next time instead of trusted.
        if m.contains("PoB took longer")
            || m.contains("PoB exited")
            || m.contains("write to PoB")
            || m.contains("not enough memory")
        {
            *g = None;
        } else if let Some(s) = g.as_mut() {
            s.loaded = None;
        }
    }
    if tree && let Ok(mut t) = TREE_LAST_USE.lock() {
        *t = std::time::Instant::now();
    }
    r
}

// ---- API

/// A build to load: its code and the DPS skill chosen for it (the character's), if any.
#[derive(Clone)]
struct Active {
    code: String,
    skill: Option<String>,
}

impl Sidecar {
    fn load_active(&mut self, a: &Active) -> Result<BuildSummary> {
        self.load_as(&a.code, a.skill.as_deref())
    }
}

/// The active character's build (its active variant) with its DPS skill, or `code` if given (CLI,
/// tests: PoB's main skill, or the strongest when that has no DPS).
fn code_or_saved(code: Option<&str>) -> Option<Active> {
    match code {
        Some(c) => Some(Active {
            code: c.to_string(),
            skill: None,
        }),
        None => crate::characters::active_build().map(|(code, skill)| Active { code, skill }),
    }
}

/// One part of the tree export (`tree.lua`: "static" | "build") of `code`, or of PoB's default tree.
fn tree_export(code: Option<&Active>, part: &str) -> Result<Value> {
    with_slot(&TREE_SIDECAR, |s| {
        if let Some(c) = code {
            s.load_active(c)?;
        }
        let v = s.request(
            &json!({ "cmd": "tree", "part": part, "fresh": code.is_none() }),
            TREE_TIMEOUT,
        )?;
        if code.is_none() {
            s.loaded = None;
        }
        Ok(v.get("tree").cloned().unwrap_or(Value::Null))
    })
}

/// The tree's per-build part: the allocation, class, points, level … and `overrides` (the build's
/// nodes that draw differently from the static part's). Kept per build.
fn tree_build_part(code: Option<&Active>) -> Result<Value> {
    match code {
        Some(c) => OUTPUTS.or_else(format!("tree\0{}", load_key(c.code.trim(), c.skill.as_deref())), || {
            tree_export(Some(c), "build")
        }),
        None => tree_export(None, "build"),
    }
}

/// The static part of tree `version` (classes, nodes, edges, bounds), exported from `code` (a build
/// of that version) the first time.
fn tree_static(version: &str, code: Option<&Active>) -> Result<Value> {
    TREE_STATIC.or_else(version.to_string(), || {
        let v = tree_export(code, "static")?;
        if v.get("version").and_then(Value::as_str) != Some(version) {
            bail!(
                "PoB exported tree {} for {version}",
                v.get("version").unwrap_or(&Value::Null)
            );
        }
        Ok(v)
    })
}

/// The passive tree for drawing (`tree.lua` export): the active build's (its class, allocation,
/// tree version), or PoB's default tree when there's no build. Local only.
pub fn tree(code: Option<&str>) -> Result<Value> {
    if let Some(p) = setup_problem() {
        bail!(p);
    }
    let code = code_or_saved(code);
    let part = tree_build_part(code.as_ref())?;
    let version = part
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(join_tree(&tree_static(&version, code.as_ref())?, part))
}

/// The Tree tab's tree: `tree`'s per-build part, with the static part (`static`) only when the UI
/// doesn't have this tree version's (`have`). The UI puts them together (`api.ts` treeData). 0.4–5 KB
/// instead of 745 KB per load. Local only.
pub fn tree_part(have: Option<&str>) -> Result<Value> {
    if let Some(p) = setup_problem() {
        bail!(p);
    }
    let code = code_or_saved(None);
    let mut part = tree_build_part(code.as_ref())?;
    let version = part
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if have != Some(version.as_str()) {
        part["static"] = tree_static(&version, code.as_ref())?;
    }
    Ok(part)
}

/// A per-build part put into its static part: the whole tree, as `tree.lua` exports it at once.
fn join_tree(static_part: &Value, mut part: Value) -> Value {
    let overrides: HashMap<u64, Value> = match part.as_object_mut().and_then(|o| o.remove("overrides")) {
        Some(Value::Array(a)) => a
            .into_iter()
            .filter_map(|n| Some((n.get("id")?.as_u64()?, n)))
            .collect(),
        _ => HashMap::new(),
    };
    if let Some(o) = static_part.as_object() {
        for (k, v) in o {
            if k == "nodes" {
                let nodes = v.as_array().into_iter().flatten().map(|n| {
                    n.get("id")
                        .and_then(Value::as_u64)
                        .and_then(|id| overrides.get(&id))
                        .unwrap_or(n)
                        .clone()
                });
                part["nodes"] = Value::Array(nodes.collect());
            } else {
                part[k] = v.clone();
            }
        }
    }
    part
}

/// The build's skill groups with PoB's DPS for each as the main skill (`tree.lua` "skills"), for the
/// Tree tab's "DPS from" picker: the active build, or `code`. Local only.
pub fn tree_skills(code: Option<&str>) -> Result<Value> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    OUTPUTS.or_else(
        format!("skills\0{}", load_key(code.code.trim(), code.skill.as_deref())),
        || {
            with_slot(&TREE_SIDECAR, |s| {
                s.load_active(&code)?;
                let v = s.request(&json!({ "cmd": "skills" }), TREE_TIMEOUT)?;
                Ok(v.get("skills").cloned().unwrap_or(Value::Null))
            })
        },
    )
}

/// Runs the optimiser (`tree.lua` "optimise"; `req` = its fields) on the active build, or `code`.
/// `on_progress` gets each progress line; `tree_stop` ends the run early with the best so far.
pub fn optimise(req: &Value, code: Option<&str>, on_progress: &mut dyn FnMut(Value)) -> Result<Value> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    optimise_active(req, &code, on_progress)
}

/// `optimise` on a given code loaded with a character's DPS skill (a plan at another level, a later
/// Next points run): without it the code loads with PoB's main skill, or the strongest, and the run
/// can optimise another skill than the first one did.
pub fn optimise_as(req: &Value, code: &str, skill: Option<&str>, on_progress: &mut dyn FnMut(Value)) -> Result<Value> {
    optimise_active(
        req,
        &Active {
            code: code.to_string(),
            skill: skill.map(str::to_string),
        },
        on_progress,
    )
}

fn optimise_active(req: &Value, code: &Active, on_progress: &mut dyn FnMut(Value)) -> Result<Value> {
    let mut body = req.clone();
    body["cmd"] = json!("optimise");
    TREE_STOP_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
    with_slot(&TREE_SIDECAR, |s| {
        s.load_active(code)?;
        // workers for the branch rework, started now so they're up by the time it begins; only for a
        // run without a time limit (Thorough): a batch waits for its slowest regrow, and with 6 workers
        // a 60 s run finds its first rework win at 54 s instead of 25 s and ends at 111 s
        let forced = std::env::var("WL_TREE_WORKERS").is_ok();
        let n = if forced || body.get("max_seconds").is_none_or(Value::is_null) {
            tree_workers()
        } else {
            0
        };
        let pool = (n > 0).then(|| Workers::start(n, code, &body, s.stdin.clone()));
        if pool.is_some() {
            body["workers"] = json!(n);
        }
        *TREE_STOP.lock().unwrap_or_else(|e| e.into_inner()) = Some(s.stdin.clone());
        let main = s.stdin.clone();
        let r = s.write(&body).and_then(|_| {
            if TREE_STOP_PENDING.swap(false, std::sync::atomic::Ordering::SeqCst) {
                tree_stop();
            }
            s.read_with_tasks(OPTIMISE_IDLE_TIMEOUT, on_progress, &mut |line| match &pool {
                Some(p) => p.submit(line),
                None => Workers::refuse(line, &main),
            })
        });
        *TREE_STOP.lock().unwrap_or_else(|e| e.into_inner()) = None;
        drop(pool);
        let v = r?;
        if v.get("ok").and_then(Value::as_bool) != Some(true) {
            bail!("{}", v.get("error").and_then(Value::as_str).unwrap_or("PoB error"));
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    })
}

/// Worker sidecars for one tree optimise: the rework's cut sets are regrown in parallel, as many at a
/// time as there are workers. Each is another PoB process (~0.4 GB measured, 0.6 allowed) with the
/// same build and DPS skill. `WL_TREE_WORKERS` sets the count (0 = none); else up to 6, leaving two
/// cores free and only as many as free memory holds above 2 GB. Measured on a level 92
/// Witchhunter tree at 115 points: best 1.120 at 185 s with 6 workers, where one process took
/// ~1,000 s to 1.106; 3 workers 0.951 at 255 s.
fn tree_workers() -> usize {
    if let Some(n) = std::env::var("WL_TREE_WORKERS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
    {
        return n.min(16);
    }
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let by_memory = std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|m| {
            m.lines().find_map(|l| {
                l.strip_prefix("MemAvailable:")
                    .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())
            })
        })
        .map(|kb| (kb / 1024).saturating_sub(2048) / 600)
        .unwrap_or(2) as usize;
    6.min(cpus.saturating_sub(2)).min(by_memory)
}

/// Longest a worker may take over one cut set.
const REGROW_TIMEOUT: Duration = Duration::from_secs(600);

struct Workers {
    tx: mpsc::Sender<(Value, Value)>,
    /// Workers still taking jobs; at 0 every task is refused at once (the main sidecar regrows it).
    alive: Arc<std::sync::atomic::AtomicUsize>,
    main: Arc<Mutex<ChildStdin>>,
    rx: Arc<Mutex<mpsc::Receiver<(Value, Value)>>>,
}

impl Drop for Workers {
    /// The run is over: a stop to the workers' regrows still running (an error path drops the pool
    /// mid-batch, which would leave their processes running for minutes), then their stdins out of the stop list
    /// (the threads end when the channel closes with this, and their sidecars with them).
    fn drop(&mut self) {
        let mut stops = TREE_WORKER_STOPS.lock().unwrap_or_else(|e| e.into_inner());
        for w in stops.iter() {
            let mut w = w.lock().unwrap_or_else(|e| e.into_inner());
            let _ = writeln!(w, "{}", json!({ "cmd": "stop" }));
            let _ = w.flush();
        }
        stops.clear();
    }
}

impl Workers {
    /// `n` threads, each starting its own sidecar with `code` loaded and taking jobs (task id, cut set)
    /// until the pool is dropped; each answer ({"cmd":"regrown","id","set"} or "error") is written to
    /// the main sidecar's stdin. A worker that fails to start answers its jobs with the error, and the
    /// main sidecar regrows those itself.
    fn start(n: usize, code: &Active, body: &Value, main: Arc<Mutex<ChildStdin>>) -> Workers {
        let (tx, rx) = mpsc::channel::<(Value, Value)>();
        let rx = Arc::new(Mutex::new(rx));
        let alive = Arc::new(std::sync::atomic::AtomicUsize::new(n));
        let run_id = format!(
            "{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        for _ in 0..n {
            let (rx, main, code, body, run_id, alive) = (
                rx.clone(),
                main.clone(),
                code.clone(),
                body.clone(),
                run_id.clone(),
                alive.clone(),
            );
            std::thread::spawn(move || {
                // started, the build loaded and the run's problem set up before the first job (the
                // main run's first growth takes seconds; a cold first batch doubles the time to
                // the first rework win)
                let side = Sidecar::spawn().and_then(|mut s| {
                    s.load_active(&code)?;
                    let mut b = body.clone();
                    b["regrow"] = json!(true);
                    b["warm"] = json!(true);
                    b["run_id"] = json!(run_id);
                    s.request(&b, REGROW_TIMEOUT)?;
                    TREE_WORKER_STOPS
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(s.stdin.clone());
                    Ok(s)
                });
                // A worker whose sidecar failed (never started, crashed, timed out) stops taking jobs:
                // else it answers each at once with an error, grabs most of every batch, and the main
                // sidecar regrows them one at a time; a timed-out reply could also be read as the next
                // job's. The last worker to stop answers what's left in the queue.
                if let Ok(mut s) = side {
                    loop {
                        let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                        let Ok((id, set)) = job else { break };
                        let mut b = body.clone();
                        b["regrow"] = json!(true);
                        b["run_id"] = json!(run_id);
                        b["set"] = set;
                        let (reply, ok) = match s.request(&b, REGROW_TIMEOUT) {
                            Ok(v) => (
                                json!({ "cmd": "regrown", "id": id, "set": v.get("set").cloned().unwrap_or(Value::Null) }),
                                true,
                            ),
                            Err(e) => (json!({ "cmd": "regrown", "id": id, "error": format!("{e:#}") }), false),
                        };
                        let mut w = main.lock().unwrap_or_else(|e| e.into_inner());
                        if writeln!(w, "{reply}").and_then(|_| w.flush()).is_err() || !ok {
                            break;
                        }
                    }
                    drop(s);
                }
                if alive.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                    let rx = rx.lock().unwrap_or_else(|e| e.into_inner());
                    let mut w = main.lock().unwrap_or_else(|e| e.into_inner());
                    while let Ok((id, _)) = rx.try_recv() {
                        let _ = writeln!(
                            w,
                            "{}",
                            json!({ "cmd": "regrown", "id": id, "error": "no workers left" })
                        );
                    }
                    let _ = w.flush();
                }
            });
        }
        Workers { tx, alive, main, rx }
    }

    /// A task line `{"tasks":[{id, set}…]}` → one job per task (refused at once with no worker left).
    fn submit(&self, line: &str) {
        if self.alive.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            return Workers::refuse(line, &self.main);
        }
        let drain = || {
            // The last worker may have stopped after the check above: what it didn't take is answered here.
            if self.alive.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                let rx = self.rx.lock().unwrap_or_else(|e| e.into_inner());
                let mut w = self.main.lock().unwrap_or_else(|e| e.into_inner());
                while let Ok((id, _)) = rx.try_recv() {
                    let _ = writeln!(
                        w,
                        "{}",
                        json!({ "cmd": "regrown", "id": id, "error": "no workers left" })
                    );
                }
                let _ = w.flush();
            }
        };
        for t in task_list(line) {
            let _ = self.tx.send((
                t.get("id").cloned().unwrap_or(Value::Null),
                t.get("set").cloned().unwrap_or(Value::Null),
            ));
        }
        drain();
    }

    /// No workers: every task answered with an error at once (the main sidecar regrows them itself).
    fn refuse(line: &str, main: &Arc<Mutex<ChildStdin>>) {
        let mut w = main.lock().unwrap_or_else(|e| e.into_inner());
        for t in task_list(line) {
            let _ = writeln!(
                w,
                "{}",
                json!({ "cmd": "regrown", "id": t.get("id").cloned().unwrap_or(Value::Null), "error": "no workers" })
            );
        }
        let _ = w.flush();
    }
}

fn task_list(line: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("tasks").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

/// The game's Build Planner JSON (`tree.lua` "planner") for `code` (e.g. an optimiser result's
/// build code) or the active build; `req` = its fields (name, description, refund). Local only.
pub fn planner(code: Option<&str>, req: &Value) -> Result<Value> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    let mut body = req.clone();
    body["cmd"] = json!("planner");
    with_slot(&TREE_SIDECAR, |s| {
        s.load_active(&code)?;
        let v = s.request(&body, TREE_TIMEOUT)?;
        Ok(v.get("build").cloned().unwrap_or(Value::Null))
    })
}

/// Asks a running optimise to stop and return its best tree so far (no-op when none runs).
pub fn tree_stop() {
    let stop = |w: &Arc<Mutex<ChildStdin>>| {
        let mut w = w.lock().unwrap_or_else(|e| e.into_inner());
        let _ = writeln!(w, "{}", json!({ "cmd": "stop" }));
        let _ = w.flush();
    };
    match TREE_STOP.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        Some(w) => stop(w),
        None => TREE_STOP_PENDING.store(true, std::sync::atomic::Ordering::SeqCst),
    }
    for w in TREE_WORKER_STOPS.lock().unwrap_or_else(|e| e.into_inner()).iter() {
        stop(w);
    }
}

/// "Find best" weights for a slot (`findbest.lua`; `req` = its fields: slot, weights, resistances,
/// attributes, corrupted, runes) on the active build, or `code`. Local only.
pub fn find_best(req: &Value, code: Option<&str>) -> Result<Value> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    let mut body = req.clone();
    body["cmd"] = json!("find_best");
    with_sidecar(|s| {
        s.load_active(&code)?;
        let v = s.request(&body, TREE_TIMEOUT)?;
        Ok(v.get("find").cloned().unwrap_or(Value::Null))
    })
}

/// Gem advice for the DPS skill (`gems.lua`): its supports' worth, support gems that would add DPS
/// (or replace one of the same family), the skill gem's next level and 20% quality. The active
/// character's build with its DPS skill, or `code`. Local only.
pub fn gems(code: Option<&str>, skill: Option<&str>) -> Result<Value> {
    let mut a =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    if code.is_some() {
        a.skill = skill.map(str::to_string);
    }
    OUTPUTS.or_else(format!("gems\0{}", load_key(a.code.trim(), a.skill.as_deref())), || {
        with_sidecar(|s| {
            s.load_active(&a)?;
            let v = s.request(&json!({ "cmd": "gems" }), TREE_TIMEOUT)?;
            Ok(v.get("gems").cloned().unwrap_or(Value::Null))
        })
    })
}

/// `load_code_as`, the build loaded in the Trade sidecar, not only looked up (`status`: scoring the
/// next fetch needs it there).
pub fn load_in_trade(code: &str, skill: Option<&str>) -> Result<BuildSummary> {
    with_sidecar(|s| s.load_as(code, skill))
}

/// A build code's (or XML's) summary as PoB loads it, without saving it; kept (the Trade sidecar
/// may then hold another build: what runs on a loaded build loads it itself).
pub fn load_code(code: &str) -> Result<BuildSummary> {
    load_code_as(code, None)
}

/// The same with a chosen DPS skill (a skill group's label; see `Sidecar::load_as`).
pub fn load_code_as(code: &str, skill: Option<&str>) -> Result<BuildSummary> {
    SUMMARIES.or_else(load_key(code.trim(), skill), || {
        with_sidecar(|s| s.load_as(code, skill))
    })
}

/// A build's main-tree points and attribute-node choices (`tree.lua` "variant"): what a tree
/// variant stores. Runs in the Trade sidecar so it isn't held up by an optimise.
pub fn variant_of(code: &str) -> Result<TreeVariant> {
    VARIANTS.or_else(code.trim().to_string(), || {
        with_sidecar(|s| {
            s.load(code)?;
            let v = s.request(&json!({ "cmd": "variant" }), TREE_TIMEOUT)?;
            serde_json::from_value(v.get("variant").cloned().unwrap_or_default()).context("decode tree variant")
        })
    })
}

/// `base` with its main tree replaced by `tree` (`tree.lua` "apply"): the code and the nodes PoB
/// didn't keep (they no longer connect on this build).
pub fn apply_tree(base: &str, tree: &TreeVariant) -> Result<(String, Vec<u32>)> {
    let key = format!("{}\0{}", base.trim(), serde_json::to_string(tree)?);
    APPLIED.or_else(key, || apply_tree_now(base, tree))
}

fn apply_tree_now(base: &str, tree: &TreeVariant) -> Result<(String, Vec<u32>)> {
    with_sidecar(|s| {
        s.load(base)?;
        let v = s.request(
            &json!({ "cmd": "apply", "nodes": tree.nodes, "attrs": tree.attrs }),
            TREE_TIMEOUT,
        )?;
        let code = v
            .get("code")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("PoB returned no build code"))?
            .to_string();
        let dropped = serde_json::from_value(v.get("dropped").cloned().unwrap_or(json!([]))).unwrap_or_default();
        Ok((code, dropped))
    })
}

/// A build a plan command made (`plans.lua`): its code and summary, notes from a template, the item
/// text an `equip` used.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Built {
    pub code: String,
    pub build: BuildSummary,
    #[serde(default, deserialize_with = "string_list")]
    pub notes: Vec<String>,
    #[serde(default)]
    pub text: Option<String>,
}

/// Lua's JSON writes an empty list as `{}`.
fn string_list<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Vec<String>, D::Error> {
    match Value::deserialize(d)? {
        Value::Array(a) => Ok(a.into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect()),
        _ => Ok(vec![]),
    }
}

/// An item for `equip`: game / PoB item text, or a trade fetch item (converted the way scoring does).
#[derive(Clone, Debug)]
pub enum ItemSource {
    Text(String),
    Trade(Value),
}

/// What `Sidecar::loaded` records: the (trimmed) code and the DPS skill it was loaded with.
fn load_key(code: &str, skill: Option<&str>) -> String {
    format!("{code}\u{0}{}", skill.unwrap_or(""))
}

/// Runs a plan command (`plans.lua`) on `code` (or on a fresh build when None, for `template`);
/// the sidecar then holds the new build, which is recorded as loaded.
fn plan_command(code: Option<&str>, req: Value) -> Result<Built> {
    with_sidecar(|s| {
        if let Some(c) = code {
            s.load(c)?;
        }
        let r = s.request(&req, TEMPLATE_TIMEOUT);
        if r.is_err() {
            // a failed command may have left the build half changed
            s.loaded = None;
        }
        let b: Built = serde_json::from_value(r?).context("decode plan result")?;
        // plans.lua's `finish` ends with load(code) without a DPS skill, as load_as(code, None)
        let key = load_key(b.code.trim(), None);
        SUMMARIES.put(key.clone(), b.build.clone());
        s.loaded = Some((key, b.build.clone()));
        Ok(b)
    })
}

/// A character from GGG's character API (the response's `character`) as a build, through PoB's own
/// importer (sidecar `import_character`): into `into` (a build code: its configuration kept) or a new
/// build. The code records the character as PoB does (`lastCharacterHash`).
pub fn import_character(character: &Value, into: Option<&str>) -> Result<Built> {
    let mut req = json!({ "cmd": "import_character", "character": character });
    if let Some(c) = into {
        req["code"] = json!(c.trim());
    }
    plan_command(None, req)
}

/// The character a build code was imported from, as PoB records it: `lastCharacterHash` (sha1 of
/// the character's name). Read from the code itself, without PoB.
pub fn character_hash(code: &str) -> Option<String> {
    use base64::Engine;
    use std::io::Read;
    let code = code.trim();
    let xml = if code.contains("<PathOfBuilding") {
        code.to_string()
    } else {
        let clean: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(clean.trim_end_matches('='))
            .or_else(|_| base64::engine::general_purpose::STANDARD.decode(&clean))
            .ok()?;
        let mut s = String::new();
        flate2::read::ZlibDecoder::new(&raw[..])
            .take(8 << 20)
            .read_to_string(&mut s)
            .ok()?;
        s
    };
    let i = xml.find("lastCharacterHash=\"")? + "lastCharacterHash=\"".len();
    let h = &xml[i..i + xml[i..].find('"')?];
    (h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit())).then(|| h.to_ascii_lowercase())
}

/// `code` at another character level, skill gems re-levelled to it.
pub fn set_level(code: &str, level: u32) -> Result<Built> {
    LEVELLED.or_else(format!("{level}\0{}", code.trim()), || {
        plan_command(Some(code), json!({ "cmd": "set_level", "level": level }))
    })
}

/// `code` with an item in `slot` ("Ring 1", …), or the slot emptied (None).
pub fn equip(code: &str, slot: &str, item: Option<&ItemSource>) -> Result<Built> {
    let req = match item {
        None => json!({ "cmd": "unequip", "slot": slot }),
        Some(ItemSource::Text(t)) => json!({ "cmd": "equip", "slot": slot, "text": t }),
        Some(ItemSource::Trade(v)) => json!({ "cmd": "equip", "slot": slot, "trade": v }),
    };
    plan_command(Some(code), req)
}

/// A new build from a gear template (`plans.lua` "template"): `spec` = {archetype, class?,
/// ascendancy?, mods?} at `level`.
pub fn template(spec: &Value, level: u32) -> Result<Built> {
    let mut req = spec.clone();
    req["cmd"] = json!("template");
    req["level"] = json!(level);
    plan_command(None, req)
}

/// The gear templates, the classes / ascendancies and the mod modes (`plans.lua` "archetypes").
pub fn archetypes() -> Result<Value> {
    if let Some(p) = setup_problem() {
        bail!(p);
    }
    with_sidecar(|s| s.request(&json!({ "cmd": "archetypes" }), TREE_TIMEOUT))
}

/// Main-tree points (allocMode 0, connected to the class start) and the option each attribute node
/// takes ("Strength" …), keyed by node id as a string.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TreeVariant {
    #[serde(default)]
    pub nodes: Vec<u32>,
    #[serde(default, deserialize_with = "attrs_map")]
    pub attrs: std::collections::BTreeMap<String, String>,
}

/// Lua's JSON writes an empty object as `[]`.
fn attrs_map<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<std::collections::BTreeMap<String, String>, D::Error> {
    match Value::deserialize(d)? {
        Value::Object(m) => Ok(m
            .into_iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
            .collect()),
        _ => Ok(Default::default()),
    }
}

/// The active character's build, loaded (starts PoB on first call).
pub fn status() -> Status {
    if let Some(p) = setup_problem() {
        return Status {
            problem: Some(p),
            ..Default::default()
        };
    }
    use crate::characters::{Sidecar, Store, View};
    match Store::default_store().active(&Sidecar) {
        Err(e) => Status {
            error: Some(format!("{e:#}")),
            ..Default::default()
        },
        Ok(None) => Status::default(),
        Ok(Some(c)) => {
            let character = Some(View::from(&c));
            match load_in_trade(c.code(), c.dps_skill()) {
                Ok(b) => Status {
                    build: Some(b),
                    character,
                    ..Default::default()
                },
                Err(e) => Status {
                    error: Some(format!("{e:#}")),
                    character,
                    ..Default::default()
                },
            }
        }
    }
}

/// Scores trade fetch items (`(listing id, item JSON)`) against the active build, or `code` if
/// given (CLI).
pub fn score(items: &[(String, Value)], code: Option<&str>) -> Result<Vec<ScoreResult>> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    let entries: Vec<Value> = items
        .iter()
        .map(|(id, item)| json!({ "id": id, "item": item }))
        .collect();
    with_sidecar(|s| {
        s.load_active(&code)?;
        let v = s.request(&json!({ "cmd": "score", "items": entries }), SCORE_TIMEOUT)?;
        serde_json::from_value(v.get("results").cloned().unwrap_or(Value::Array(vec![]))).context("decode scores")
    })
}

/// Scores items given as the game's item text (`(id, text)`: copied items) against the active build.
pub fn score_texts(items: &[(String, String)], code: Option<&str>) -> Result<Vec<ScoreResult>> {
    let code =
        code_or_saved(code).ok_or_else(|| anyhow!("no build: paste a PoB build code on the Character tab first"))?;
    let entries: Vec<Value> = items
        .iter()
        .map(|(id, text)| json!({ "id": id, "text": text }))
        .collect();
    with_sidecar(|s| {
        s.load_active(&code)?;
        let v = s.request(&json!({ "cmd": "score", "items": entries }), SCORE_TIMEOUT)?;
        serde_json::from_value(v.get("results").cloned().unwrap_or(Value::Array(vec![]))).context("decode scores")
    })
}
