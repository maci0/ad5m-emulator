# shellcheck shell=bash disable=SC2154
# Sourced by the build scripts: archives and toolchains of the boot chain.
# Wants $here (tools/bootchain), $dl and $tc. Archives are listed with their
# SHA-256 in sources.tsv.

# fetch NAME...: put archives into $dl, checked
fetch() {
    local want sha name urls url
    for want in "$@"; do
        IFS=$'\t' read -r sha name urls < <(grep -P "\t$want\t" "$here/sources.tsv")
        if [[ ! -f $dl/$name ]]; then
            [[ $urls != - ]] || { echo "missing: $dl/$name ($sha)" >&2; return 1; }
            rm -f "$dl/$name.part"
            for url in $urls; do
                curl -fsSL --connect-timeout 30 --speed-limit 1000 \
                    --speed-time 60 "$url" >>"$dl/$name.part"
            done
            echo "$sha  $dl/$name.part" | sha256sum -c --quiet -
            mv "$dl/$name.part" "$dl/$name"
        fi
        echo "$sha  $dl/$name" | sha256sum -c --quiet -
    done
}

# toolchain ARCHIVE...: fetch and unpack to $tc/<name without suffix>
toolchain() {
    local name dir
    for name in "$@"; do
        fetch "$name"
        dir=$tc/${name%%.*}
        if [[ ! -d $dir ]]; then
            rm -rf "$dir.part"
            mkdir "$dir.part"
            tar -xf "$dl/$name" -C "$dir.part" --strip-components=1
            mv "$dir.part" "$dir"
        fi
    done
}
