#!/bin/sh
set -eu

REPO="plivo-labs/glance"
# Overridable (like the CLI's self-update) so CI can point at a local release host.
RELEASES="${GLANCE_RELEASE_BASE:-https://github.com/${REPO}/releases}"
INSTALL_DIR="${GLANCE_INSTALL_DIR:-$HOME/.local/bin}"

main() {
    platform="$(detect_platform)"
    arch="$(detect_arch)"
    artifact="glance-${arch}-${platform}"
    bin="glance"
    if [ "$platform" = "windows" ]; then
        artifact="glance-x64-windows" # Windows on ARM runs the x64 build under emulation
        bin="glance.exe"
    fi

    version="$(latest_version)"
    if [ -z "$version" ]; then
        err "could not determine latest version — has a release been published?"
    fi
    say "Installing glance $version ($arch-$platform)"

    tmpdir="$(mktemp -d)"
    trap 'rm -rf "$tmpdir"' EXIT

    url="${RELEASES}/download/${version}/${artifact}"
    say "Downloading ${url}.gz"
    download "${url}.gz" "$tmpdir/glance.gz"
    download "${url}.sha256" "$tmpdir/glance.sha256"
    decompress "$tmpdir/glance.gz"
    verify_checksum "$tmpdir/glance" "$tmpdir/glance.sha256"

    mkdir -p "$INSTALL_DIR"
    # A running glance.exe cannot be overwritten, but it can be renamed aside (as self-update does).
    if [ "$platform" = "windows" ] && [ -f "$INSTALL_DIR/$bin" ]; then
        rm -f "$INSTALL_DIR/$bin.old"
        mv "$INSTALL_DIR/$bin" "$INSTALL_DIR/$bin.old"
    fi
    mv "$tmpdir/glance" "$INSTALL_DIR/$bin"
    chmod +x "$INSTALL_DIR/$bin"
    say "Installed glance to $INSTALL_DIR/$bin"

    if ! echo "$PATH" | tr ':' '\n' | grep -qx "$INSTALL_DIR"; then
        warn "$INSTALL_DIR is not in your PATH"
        add_to_path "$INSTALL_DIR"
    fi

    if [ -n "${GLANCE_API_URL:-}" ]; then
        seed_config "$GLANCE_API_URL"
    fi

    install_skill

    say ""
    say "Done! Run 'glance login' to get started."
}

# Install the glance-cli skill so AI agents (Claude Code, …) know how to drive the CLI. Uses the
# freshly-installed binary — NO Node/npx needed (the binary audience usually has neither). Never
# fatal: the binary is what matters; a skill hiccup must not abort the install.
install_skill() {
    "$INSTALL_DIR/$bin" skill install || warn "Skill install skipped — add later with: glance skill install"
}

detect_platform() {
    case "$(uname -s)" in
        Linux*)  echo "linux" ;;
        Darwin*) echo "darwin" ;;
        MINGW*|MSYS*|CYGWIN*) echo "windows" ;; # Git Bash - the shell Claude Code uses on Windows
        *)       err "unsupported platform: $(uname -s)" ;;
    esac
}

detect_arch() {
    case "$(uname -m)" in
        x86_64|amd64)  echo "x64" ;;
        aarch64|arm64) echo "arm64" ;;
        *)             err "unsupported architecture: $(uname -m)" ;;
    esac
}

# Resolve the latest release tag WITHOUT the GitHub API (anonymous api.github.com is capped at
# 60 req/hr/IP — shared NATs/CI hit it and the install silently fails). Mirrors the CLI's own
# self-update path (packages/cli/upgrade_io.go): the /releases/latest page 302-redirects to
# /releases/tag/<tag>, so the tag rides in the redirect target's Location header — no API, no token.
latest_version() {
    latest_url="${RELEASES}/latest"
    location=""
    if command -v curl > /dev/null 2>&1; then
        # -I HEAD (no body), no -L: read the single 302's Location header. --fail does not trip on 3xx.
        location="$(curl -fsSI "$latest_url" 2>/dev/null \
            | awk 'tolower($1) == "location:" { print $2 }' | tail -1)"
    elif command -v wget > /dev/null 2>&1; then
        # wget follows redirects; -S dumps each response's headers to stderr — grab the last Location.
        location="$(wget -S -O /dev/null "$latest_url" 2>&1 \
            | awk 'tolower($1) == "location:" { loc = $2 } END { print loc }')"
    else
        err "curl or wget is required"
    fi
    # Extract <tag> from .../releases/tag/<tag>; the [^...] class stops at any trailing CR/query.
    echo "$location" | sed -n 's|.*/tag/\([^/?#[:space:]]*\).*|\1|p'
}

download() {
    if command -v curl > /dev/null 2>&1; then
        curl -fsSL "$1" -o "$2"
    elif command -v wget > /dev/null 2>&1; then
        wget -qO "$2" "$1"
    else
        err "curl or wget is required"
    fi
}

decompress() {
    if command -v gunzip > /dev/null 2>&1; then
        gunzip "$1"
    elif command -v gzip > /dev/null 2>&1; then
        gzip -d "$1"
    else
        err "gzip or gunzip is required to decompress the download"
    fi
}

verify_checksum() {
    file="$1"
    checksum_file="$2"
    say "Verifying checksum"
    expected="$(awk '{print $1}' "$checksum_file")"
    if command -v sha256sum > /dev/null 2>&1; then
        actual="$(sha256sum "$file" | awk '{print $1}')"
    elif command -v shasum > /dev/null 2>&1; then
        actual="$(shasum -a 256 "$file" | awk '{print $1}')"
    else
        err "sha256sum or shasum is required for checksum verification"
    fi
    if [ "$actual" != "$expected" ]; then
        err "checksum mismatch — download may be corrupt or tampered with
    expected: $expected
    actual:   $actual"
    fi
    say "Checksum verified"
}

detect_profile() {
    if [ -n "${ZSH_VERSION:-}" ] || [ -f "$HOME/.zshrc" ]; then
        echo "$HOME/.zshrc"
    elif [ -f "$HOME/.bashrc" ]; then
        echo "$HOME/.bashrc"
    elif [ -f "$HOME/.profile" ]; then
        echo "$HOME/.profile"
    fi
}

add_to_path() {
    dir="$1"
    profile="$(detect_profile)"
    if [ -n "$profile" ]; then
        if ! grep -qF "$dir" "$profile" 2>/dev/null; then
            echo "" >> "$profile"
            echo "# Added by glance installer" >> "$profile"
            echo "export PATH=\"${dir}:\$PATH\"" >> "$profile"
            say "Added $dir to PATH in $profile — restart your shell or run: source $profile"
        fi
    else
        say "Add this to your shell profile: export PATH=\"${dir}:\$PATH\""
    fi
}

# Seed the CLI's own config so `glance login` targets this instance immediately — even in the shell
# that ran the installer (the CLI reads ~/.glance/config.json before any profile export is sourced).
# Never clobber an existing config: it may already hold a login token.
seed_config() {
    url="$1"
    home="$HOME"
    # glance.exe reads its config under %USERPROFILE%, which Git Bash's $HOME may not match.
    if [ "$platform" = "windows" ] && [ -n "${USERPROFILE:-}" ]; then
        home="$(cygpath -u "$USERPROFILE" 2>/dev/null || echo "$USERPROFILE")"
    fi
    cfg="$home/.glance/config.json"
    if [ -f "$cfg" ]; then
        say "Existing config left as-is: $cfg"
        return 0
    fi
    mkdir -p "$home/.glance"
    printf '{\n  "apiUrl": "%s"\n}\n' "$url" > "$cfg"
    say "Configured instance: $url"
}

say()  { printf "  \033[1;32mglance\033[0m: %s\n" "$*"; }
warn() { printf "  \033[1;33mglance\033[0m: %s\n" "$*"; }
err()  { printf "  \033[1;31mglance\033[0m: %s\n" "$*" >&2; exit 1; }

main
