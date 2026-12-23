{
  pkgs,
  bun,
  bun2nix,
  rustToolchain,
  worktreeCache ? null,
}:
let
  inherit (pkgs) lib;
  linuxLibraries = with pkgs; [
    libpulseaudio
    pipewire
    stdenv.cc.cc.lib
    zlib
  ];
in
pkgs.mkShell (
  {
    name = "omp-dev";

    packages =
      [ bun bun2nix rustToolchain ]
      ++ (with pkgs; [
        cargo-nextest
        rustPlatform.bindgenHook
        nixfmt
        typescript-language-server

        python312
        python312Packages.pip
        uv
        basedpyright

        bash
        cacert
        curl
        fd
        git
        imagemagick
        openssh
        ripgrep
        sqlite
        unzip

        cmake
        ninja
        pkg-config
        zig

        cairo
        giflib
        libjpeg
        librsvg
        openssl
        pango
        pcre2
        zlib
      ])
      ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux linuxLibraries
      ++ lib.optional (worktreeCache != null) worktreeCache;

    PCRE2_SYS_STATIC = "1";
    RUST_SRC_PATH = "${rustToolchain}/lib/rustlib/src/rust/library";
  }
  // lib.optionalAttrs (worktreeCache != null) {
    shellHook = ''
      if [ -z "''${RUSTC_WRAPPER+x}" ] && [ -z "''${CARGO_BUILD_RUSTC_WRAPPER+x}" ]; then
        export RUSTC_WRAPPER=${worktreeCache}/bin/omp-kache
      fi
    '';
  }
  // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
    LD_LIBRARY_PATH = lib.makeLibraryPath linuxLibraries;
  }
)
