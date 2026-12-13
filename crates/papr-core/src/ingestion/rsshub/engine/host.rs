//! Host tools are discovered afresh for each installation/start. Saved installer
//! details are for display only. Never execute a path from the manifest.
use super::*;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    pub version: String,
    pub path: PathBuf,
    pub bundled: bool,
}

impl Tool {
    pub(super) fn server(&self, app: &Path) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.path);
        if self.name == "Bun" {
            cmd.arg("run");
        }
        cmd.current_dir(app)
            .arg("server.mjs")
            .env_clear()
            .stdin(std::process::Stdio::piped())
            .kill_on_drop(true);
        cmd
    }
}

pub(super) struct InstallRequest<'a> {
    pub client: &'a reqwest::Client,
    pub mirror: bool,
    pub proxy: &'a EngineProxyMode,
    pub spec: &'a str,
    pub target: Option<&'a str>,
    pub current: Option<&'a str>,
}

impl InstallRequest<'_> {
    // Verify the staged package before running any of its code.
    fn validate(&self, app: &Path) -> AppResult<String> {
        let staged_server = app.join("server.mjs");
        let rsshub_version = read_installed_rsshub_version_in(app)?;
        let staged_entry = app
            .join("node_modules")
            .join("rsshub")
            .join("dist-lib")
            .join("magpie-server.mjs");
        if !is_regular_file(&staged_server) || !is_regular_file(&staged_entry) {
            return Err(AppError::other(
                "rsshub engine: staged install is missing server entrypoint",
            ));
        }

        if let Some(want) = self.target {
            if compare_npm_versions(&rsshub_version, want) != Ordering::Equal {
                return Err(AppError::other(format!(
                    "rsshub engine: registry installed rsshub {rsshub_version}, expected {want}"
                )));
            }
        }
        if let Some(cur) = self.current {
            if compare_npm_versions(&rsshub_version, cur) == Ordering::Less {
                return Err(AppError::other(format!(
                    "rsshub engine: refusing to downgrade rsshub {cur} -> {rsshub_version}"
                )));
            }
        }

        Ok(rsshub_version)
    }
}

#[derive(Default)]
pub(super) struct Host {
    dirs: Vec<PathBuf>,
    browsers: Vec<PathBuf>,
}

impl Host {
    pub(super) fn discover() -> Self {
        let mut host = Self::default();
        if let Some(path) = std::env::var_os("PATH") {
            host.dirs
                .extend(std::env::split_paths(&path).filter(|p| p.is_absolute()));
        }
        #[cfg(target_os = "macos")]
        {
            host.dirs
                .extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
            host.browsers.extend(
                [
                    "/Applications/Chromium.app/Contents/MacOS/Chromium",
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                ]
                .map(PathBuf::from),
            );
        }
        #[cfg(windows)]
        for dir in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(std::env::var_os)
        {
            host.browsers
                .push(PathBuf::from(dir).join("Google/Chrome/Application/chrome.exe"));
        }
        host
    }

    fn find(&self, name: &str) -> Option<PathBuf> {
        let extensions: &[&str] = if cfg!(windows) {
            if matches!(name, "npm" | "pnpm") {
                &["exe", "cmd"]
            } else {
                &["exe"]
            }
        } else {
            &[""]
        };
        self.dirs
            .iter()
            .flat_map(|dir| {
                extensions
                    .iter()
                    .map(move |ext| dir.join(name).with_extension(ext))
            })
            .find(|p| executable(p))
    }

    async fn tool(&self, name: &str, program: &str) -> Option<Tool> {
        let path = self.find(program)?;
        let mut cmd = tool_command(&path, None, &EngineProxyMode::None);
        cmd.arg("--version");
        let out = run_tool(cmd, program, Duration::from_secs(5)).await.ok()?;
        if !out.status.success() {
            return None;
        }
        let version = String::from_utf8_lossy(&out.stdout)
            .trim()
            .trim_start_matches('v')
            .to_string();
        semver::Version::parse(&version).ok()?;
        Some(Tool {
            name: name.into(),
            version,
            path,
            bundled: false,
        })
    }

    pub(super) async fn runtimes(&self, root: &Path, app: &Path, info: &EngineInfo) -> Vec<Tool> {
        let mut tools = Vec::new();
        if let Some(node) = self.tool("Node.js", "node").await {
            if supports_node(app, &node.version) {
                tools.push(node);
            }
        }
        if let Some(bun) = self.tool("Bun", "bun").await {
            tools.push(bun);
        }
        let path = EngineManager::bun_bin(root);
        if is_executable_regular_file(&path) {
            tools.push(Tool {
                name: "Bun".into(),
                path,
                version: info.bun_version.clone(),
                bundled: true,
            });
        }
        tools
    }

    pub(super) async fn install(
        &self,
        root: &Path,
        app: &Path,
        request: &InstallRequest<'_>,
    ) -> AppResult<(Tool, Tool, String)> {
        let registry = if request.mirror {
            NPM_REGISTRY_CN
        } else {
            NPM_REGISTRY_DEFAULT
        };
        let node = self.tool("Node.js", "node").await;
        let bun = self.tool("Bun", "bun").await;
        let mut installers = Vec::new();
        if node.is_some() {
            for name in ["pnpm", "npm"] {
                if let Some(pm) = self.tool(name, name).await {
                    installers.push(pm);
                }
            }
        }
        installers.extend(bun.clone());
        for pm in installers {
            if let Err(err) = install_package(&pm, app, request.spec, registry, request.proxy).await
            {
                log::warn!(
                    "rsshub engine: {} failed, trying next installer: {err}",
                    pm.name
                );
                continue;
            }
            let version = request.validate(app)?;
            for runtime in node
                .iter()
                .filter(|n| supports_node(app, &n.version))
                .chain(bun.iter())
            {
                if probe_server(runtime, app).await {
                    return Ok((runtime.clone(), pm, version));
                }
            }
            // A different Node package manager won't fix a version mismatch.
            if node
                .as_ref()
                .is_none_or(|n| !supports_node(app, &n.version))
                && bun.is_none()
            {
                break;
            }
        }
        let version = ensure_bun(root, request.client, request.mirror).await?;
        let runtime = Tool {
            name: "Bun".into(),
            version,
            path: EngineManager::bun_bin(root),
            bundled: true,
        };
        install_package(&runtime, app, request.spec, registry, request.proxy).await?;
        Ok((runtime.clone(), runtime, request.validate(app)?))
    }

    pub(super) async fn browser(
        &self,
        runtime: &Tool,
        app: &Path,
        explicit: Option<&str>,
        bundled: Option<&Path>,
    ) -> Option<Tool> {
        let mut paths = Vec::new();
        if let Some(path) = explicit
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("CHROMIUM_EXECUTABLE_PATH").map(PathBuf::from))
        {
            paths.push(path);
        }
        for name in [
            "chromium",
            "chromium-browser",
            "google-chrome",
            "google-chrome-stable",
            "chrome",
            "chrome-headless-shell",
            "chromium-headless-shell",
        ] {
            paths.extend(self.find(name));
        }
        paths.extend(self.browsers.clone());
        for path in paths {
            if path.is_absolute() && executable(&path) {
                if let Some(browser) = probe_browser(runtime, app, Some(&path), None)
                    .await
                    .ok()
                    .flatten()
                {
                    return Some(browser);
                }
            }
        }
        // Let this RSSHub package's Patchright resolve its own compatible cache.
        if let Some(browser) = probe_browser(runtime, app, None, None).await.ok().flatten() {
            return Some(browser);
        }
        if let Some(dir) = bundled.filter(|dir| dir_is_non_empty(dir)) {
            return probe_browser(runtime, app, None, Some(dir))
                .await
                .ok()
                .flatten();
        }
        None
    }
}

fn executable(path: &Path) -> bool {
    // PATH entries may be symlinks (notably npm). Preserve the original name
    // for multicall shims, but check the target's execute permissions.
    path.canonicalize()
        .is_ok_and(|p| is_executable_regular_file(&p))
}

fn supports_node(app: &Path, version: &str) -> bool {
    let Ok(raw) = std::fs::read(app.join("node_modules/rsshub/package.json")) else {
        return false;
    };
    let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return false;
    };
    let Ok(node) = semver::Version::parse(version) else {
        return false;
    };
    let range = pkg["engines"]["node"].as_str().unwrap_or(">=20.11");
    range.split("||").any(|r| {
        let req = r.split_whitespace().collect::<Vec<_>>().join(", ");
        semver::VersionReq::parse(&req).is_ok_and(|v| v.matches(&node))
    })
}

async fn install_package(
    pm: &Tool,
    app: &Path,
    spec: &str,
    registry: &str,
    proxy: &EngineProxyMode,
) -> AppResult<()> {
    // Each attempt gets a clean staging directory, never a different manager's lockfile.
    if app.exists() {
        std::fs::remove_dir_all(app).map_err(|e| AppError::other(format!("reset staging: {e}")))?;
    }
    std::fs::create_dir_all(app).map_err(|e| AppError::other(format!("create staging: {e}")))?;
    std::fs::write(app.join("package.json"), APP_PACKAGE_JSON)
        .map_err(|e| AppError::other(format!("write package.json: {e}")))?;
    std::fs::write(app.join("server.mjs"), APP_SERVER_MJS)
        .map_err(|e| AppError::other(format!("write server.mjs: {e}")))?;
    let mut cmd = tool_command(&pm.path, Some(app), proxy);
    match pm.name.as_str() {
        "npm" => cmd.args([
            "install",
            spec,
            "--save-exact",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
        ]),
        "pnpm" => cmd.args([
            "add",
            spec,
            "--save-exact",
            "--ignore-scripts",
            "--ignore-workspace",
        ]),
        _ => cmd.args(["add", spec, "--exact"]),
    };
    cmd.arg(format!("--registry={registry}"))
        .env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1")
        .env("PUPPETEER_SKIP_DOWNLOAD", "1")
        .env("PUPPETEER_SKIP_CHROMIUM_DOWNLOAD", "1");
    let action = format!("{} add {spec}", pm.name.to_lowercase());
    let output = run_tool(cmd, &action, INSTALL_BUDGET).await?;
    if !output.status.success() {
        return Err(format_cmd_failure(&action, &output));
    }
    Ok(())
}

pub(super) async fn healthy_child(child: &mut Child, port: u16, budget: Duration) -> bool {
    // Child::wait drops its stdin. Magpie treats EOF as a host shutdown.
    let stdin = child.stdin.take();
    let healthy = tokio::select! {
        _ = child.wait() => false,
        healthy = wait_healthy(port,budget) => healthy,
    };
    child.stdin = stdin;
    healthy
}

async fn probe_server(tool: &Tool, app: &Path) -> bool {
    let Ok(port) = free_port() else { return false };
    let Ok(env) = build_child_env(&BTreeMap::new(), port, app, false) else {
        return false;
    };
    let Ok(mut child) = tool
        .server(app)
        .envs(env)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let healthy = healthy_child(&mut child, port, START_BUDGET).await;
    let _ = child.kill().await;
    healthy
}

// Resolve from rsshub itself for pnpm's isolated node_modules layout.
pub(super) fn patchright(app: &Path) -> Option<PathBuf> {
    let pkg = app.join("node_modules/rsshub").canonicalize().ok()?;
    [
        pkg.join("node_modules/patchright"),
        pkg.parent()?.join("patchright"),
        app.join("node_modules/patchright"),
    ]
    .into_iter()
    .find(|p| p.join("cli.js").is_file())
}

const PROBE: &str = r#"
(async () => {
  const { chromium } = require(process.env.PAPR_PATCHRIGHT);
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || chromium.executablePath();
  const browser = await chromium.launch({ executablePath, headless: true, timeout: 5000 });
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    console.log(JSON.stringify([executablePath, browser.version()]));
  } finally { await browser.close(); }
})().catch(() => process.exit(1));
"#;

// A timed-out probe must fail the update, never discard an existing browser.
pub(super) async fn managed_browser(runtime: &Tool, app: &Path, dir: &Path) -> AppResult<bool> {
    if !dir_is_non_empty(dir) {
        return Ok(false);
    }
    Ok(probe_browser(runtime, app, None, Some(dir))
        .await?
        .is_some())
}

async fn probe_browser(
    runtime: &Tool,
    app: &Path,
    path: Option<&Path>,
    registry: Option<&Path>,
) -> AppResult<Option<Tool>> {
    let Some(module) = patchright(app) else {
        return Ok(None);
    };
    let mut cmd = tool_command(&runtime.path, Some(app), &EngineProxyMode::None);
    cmd.env("PAPR_PATCHRIGHT", module).args(["-e", PROBE]);
    if let Some(p) = path {
        cmd.env("CHROMIUM_EXECUTABLE_PATH", p);
    }
    if let Some(dir) = registry {
        cmd.env("PLAYWRIGHT_BROWSERS_PATH", dir);
    } else if let Some(dir) = std::env::var_os("PLAYWRIGHT_BROWSERS_PATH") {
        cmd.env("PLAYWRIGHT_BROWSERS_PATH", dir);
    }
    let out = run_tool(cmd, "probe chromium", Duration::from_secs(10)).await?;
    if !out.status.success() {
        return Ok(None);
    }
    let (path, version) = serde_json::from_slice(&out.stdout).map_err(|e| {
        AppError::other(format!("rsshub engine: invalid Chromium probe output: {e}"))
    })?;
    Ok(Some(Tool {
        name: "Chromium".into(),
        path,
        version,
        bundled: registry.is_some(),
    }))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn script(path: &Path, body: &str) {
        std::fs::write(path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn node_engine_range_and_pnpm_dependency_layout() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path();
        let modules = app.join("node_modules");
        let isolated = modules.join(".pnpm/rsshub@1/node_modules");
        std::fs::create_dir_all(isolated.join("rsshub")).unwrap();
        std::fs::create_dir_all(isolated.join("patchright")).unwrap();
        std::fs::write(isolated.join("patchright/cli.js"), "").unwrap();
        symlink(isolated.join("rsshub"), modules.join("rsshub")).unwrap();
        std::fs::write(
            isolated.join("rsshub/package.json"),
            r#"{"engines":{"node":"^26.13.0 || >=28.1 <29"}}"#,
        )
        .unwrap();
        assert!(supports_node(app, "26.15.0"));
        assert!(supports_node(app, "28.2.0"));
        assert!(!supports_node(app, "26.12.9"));
        assert!(!supports_node(app, "27.0.0"));
        assert_eq!(
            patchright(app).unwrap(),
            isolated.join("patchright").canonicalize().unwrap()
        );
    }

    #[tokio::test]
    async fn system_install_uses_pnpm_then_npm_and_never_owns_host_files() {
        let dir = tempfile::tempdir().unwrap();
        let tools = dir.path();
        let root = tools.join("engine");
        let manager = EngineManager {
            host: Host {
                dirs: vec![tools.to_owned()],
                browsers: vec![],
            },
            ..EngineManager::new(root.clone())
        };
        script(
            &tools.join("node"),
            r#"
case "$1" in
  --version) echo v26.15.0 ;;
  -e) test -n "$CHROMIUM_EXECUTABLE_PATH"
      printf '["%s","159.0"]\n' "$CHROMIUM_EXECUTABLE_PATH" ;;
  server.mjs) exec python3 -c 'import os,http.server
http.server.HTTPServer(("127.0.0.1",int(os.environ["PORT"])),http.server.BaseHTTPRequestHandler).serve_forever()' ;;
  *) exit 1 ;;
esac"#,
        );
        let installer = r#"
if [ "$1" = --version ]; then echo 12.0.0; exit; fi
test "$2" = rsshub@2.5.0
test "$PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD" = 1
test ! -f previous
mkdir -p node_modules/rsshub/dist-lib node_modules/patchright
touch node_modules/rsshub/dist-lib/magpie-server.mjs node_modules/patchright/cli.js
echo '{"version":"2.5.0","engines":{"node":"^26.13.0"}}' >node_modules/rsshub/package.json"#;
        script(&tools.join("pnpm"), installer);
        script(&tools.join("npm"), installer);
        script(&tools.join("chromium"), "exit 0");
        let client = reqwest::Client::new();
        for expected in ["pnpm", "npm"] {
            let info = manager
                .install_or_update(&client, false, &EngineProxyMode::None, Some("2.5.0"))
                .await
                .unwrap();
            assert_eq!(info.installer.unwrap().name, expected);
            assert!(info.bun_version.is_empty());
            assert!(!root.join("bin").exists());
            script(
                &tools.join("pnpm"),
                r#"if [ "$1" = --version ]; then echo 12.0.0; exit; fi
touch previous
exit 1"#,
            );
        }
        manager
            .install_browser(&EngineProxyMode::None)
            .await
            .unwrap();
        assert!(!root.join("browser").exists());
        assert_eq!(
            manager.status().await.browser.unwrap().path,
            tools.join("chromium")
        );
        let custom = tools.join("custom");
        script(&custom, "exit 0");
        assert_eq!(
            manager
                .status_with_browser(custom.to_str())
                .await
                .browser
                .unwrap()
                .path,
            custom
        );
        manager.uninstall().await.unwrap();
        for name in ["node", "pnpm", "npm", "chromium", "custom"] {
            assert!(tools.join(name).is_file());
        }
    }
}
