//! Meridian — a Zed context-server extension exposing geospatial tools to the agent.
//!
//! The extension itself is a thin shim: Zed runs this WASM component to ask
//! *how* to start the MCP server, then spawns that process and speaks MCP to it
//! over stdio. All the actual work lives in the `@eknowles/meridian-mcp` npm
//! package, which this shim installs with Zed's bundled Node.

use serde::Deserialize;
use zed_extension_api::{
    self as zed, settings::ContextServerSettings, ContextServerId, Command, Project, Result,
};

const PACKAGE_NAME: &str = "@eknowles/meridian-mcp";
const SERVER_PATH: &str = "node_modules/@eknowles/meridian-mcp/dist/index.js";

struct MeridianExtension;

/// The `settings` block users may put under `context_servers.meridian` in
/// their Zed settings. Everything is optional.
#[derive(Debug, Deserialize, Default)]
#[serde(default)]
struct MeridianSettings {
    /// Pin the directory that relative paths resolve against. Defaults to the
    /// working directory Zed spawns the server in.
    root: Option<String>,
    /// Skip the npm install and run a local checkout instead — the path to a
    /// built `dist/index.js`. Useful while developing the server itself.
    server_path: Option<String>,
}

impl MeridianExtension {
    /// Make sure the npm package is present, installing or upgrading as needed.
    ///
    /// `npm_package_latest_version` hits the network, so a failure there is
    /// treated as "offline, use whatever is on disk" rather than a hard error;
    /// an editor that cannot reach npm should still start a server it already
    /// has.
    fn ensure_installed(&self) -> Result<()> {
        let installed = zed::npm_package_installed_version(PACKAGE_NAME)?;

        let latest = match zed::npm_package_latest_version(PACKAGE_NAME) {
            Ok(v) => v,
            Err(err) => {
                return if installed.is_some() {
                    Ok(())
                } else {
                    Err(format!(
                        "Meridian could not reach npm to install {PACKAGE_NAME}: {err}"
                    ))
                };
            }
        };

        if installed.as_deref() == Some(latest.as_str()) {
            return Ok(());
        }

        zed::npm_install_package(PACKAGE_NAME, &latest).map_err(|err| {
            format!("Meridian failed to install {PACKAGE_NAME}@{latest}: {err}")
        })
    }
}

impl zed::Extension for MeridianExtension {
    fn new() -> Self {
        Self
    }

    fn context_server_command(
        &mut self,
        context_server_id: &ContextServerId,
        project: &Project,
    ) -> Result<Command> {
        let settings = ContextServerSettings::for_project(context_server_id.as_ref(), project)
            .ok()
            .and_then(|s| s.settings)
            .and_then(|v| zed::serde_json::from_value::<MeridianSettings>(v).ok())
            .unwrap_or_default();

        let script = match &settings.server_path {
            Some(path) => path.clone(),
            None => {
                self.ensure_installed()?;
                SERVER_PATH.to_string()
            }
        };

        let mut env = Vec::new();
        if let Some(root) = settings.root {
            env.push(("MERIDIAN_ROOT".to_string(), root));
        }

        Ok(Command {
            command: zed::node_binary_path()?,
            args: vec![script],
            env,
        })
    }

    fn context_server_configuration(
        &mut self,
        _context_server_id: &ContextServerId,
        _project: &Project,
    ) -> Result<Option<zed::ContextServerConfiguration>> {
        Ok(Some(zed::ContextServerConfiguration {
            installation_instructions: INSTALLATION_INSTRUCTIONS.to_string(),
            settings_schema: SETTINGS_SCHEMA.to_string(),
            default_settings: DEFAULT_SETTINGS.to_string(),
        }))
    }
}

zed::register_extension!(MeridianExtension);

const INSTALLATION_INSTRUCTIONS: &str = r#"
Meridian needs no API key and no account.

On first use it installs `@eknowles/meridian-mcp` from npm using the Node
runtime Zed already ships, then runs it as a local process. Nothing leaves your
machine — every tool reads files from the open project and computes locally.

Paths you pass to the tools are resolved against the project root, and anything
resolving outside it is refused. Set `root` if you want to pin that base
directory explicitly.

If you are working on the server itself, set `server_path` to your built
`dist/index.js` and Meridian will skip the npm install entirely.
"#;

const SETTINGS_SCHEMA: &str = r#"{
  "type": "object",
  "properties": {
    "root": {
      "type": "string",
      "description": "Directory that relative paths resolve against. Defaults to the project root."
    },
    "server_path": {
      "type": "string",
      "description": "Path to a local build of the MCP server (dist/index.js). Skips the npm install."
    }
  },
  "additionalProperties": false
}"#;

const DEFAULT_SETTINGS: &str = r#"{
  "context_servers": {
    "meridian": {
      "source": "extension",
      "settings": {}
    }
  }
}"#;
