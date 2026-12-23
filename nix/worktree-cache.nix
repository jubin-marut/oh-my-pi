{ pkgs }:
let
  # Keep the release client and its matching engine together without rewriting
  # their Mach-O binaries. The pinned nixpkgs source build fails on Darwin.
  kache = pkgs.runCommand "omp-kache-2.5.0" {
    src = pkgs.fetchurl {
      url = "https://github.com/kunobi-ninja/kache/releases/download/v2.5.0/kache-aarch64-apple-darwin.tar.gz";
      hash = "sha256-fdGRnBE6/rhKCa63neFPebbtYBOdowSHLShXo/2S7Zc=";
    };
  } ''
    tar -xzf "$src" kache kache-engine
    install -Dm755 kache "$out/bin/kache"
    install -Dm755 kache-engine "$out/bin/kache-engine"
  '';
  policy = ''
    ignore_env = true
    local_only = true
    local_max_size = "6GiB"
    daemon_idle_timeout_secs = 300

    # Reuse compiler blobs, not other worktrees' mutable Cargo state. Do not
    # let the daemon rewrite or remove files in existing target directories.
    seed_new_targets = false
    seed_incremental = false
    auto_share_target_files = false
    auto_clean_orphaned_targets = false
    auto_clean_idle_targets_days = 0
    auto_clean_unused_units_days = 0
    auto_clean_superseded_executables = 0
    auto_clean_outdated_units = false
    auto_recover_targets = false
  '';
  # A daemon keeps the policy it started with. Share only with the same
  # package and policy, not a default daemon or an older OMP wrapper.
  revision = builtins.substring 0 20 (builtins.hashString "sha256" "${kache}\n${policy}");
  cachePath = ".cache/omp-kache/${revision}";
  config = pkgs.writeText "omp-worktree-cache.toml" ''
    [cache]
    local_store = "~/${cachePath}"
    runtime_dir = "~/${cachePath}"
    ${policy}
  '';
in
pkgs.writeShellScriptBin "omp-kache" ''
  export KACHE_CONFIG=${config}
  export KACHE_HOST_CONFIG=""
  export KACHE_SOCKET_PATH="$HOME/${cachePath}/d.sock"
  unset KACHE_TRUST_DOMAIN
  exec ${kache}/bin/kache "$@"
''
