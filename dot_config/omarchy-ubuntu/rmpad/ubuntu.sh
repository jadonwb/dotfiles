# Personal git source package: build the Go CLI (rmpad), Qt Quick GUI (rmpad-gui),
# and ship the jadon.rmpad Omarchy bar widget under /usr/share/rmpad/omarchy-plugin.
build() {
  export PATH="$HOME/.local/share/mise/shims:$PATH"
  (
    cd "$pkgname"
    mkdir -p build
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o build/rmpad ./cmd/rmpad
  )
  cmake -B "$pkgname/desktop/build" -S "$pkgname/desktop" -G Ninja -DCMAKE_BUILD_TYPE=Release
  cmake --build "$pkgname/desktop/build"
}

package() {
  install -Dm755 "$pkgname/build/rmpad" "$pkgdir/usr/bin/rmpad"
  DESTDIR="$pkgdir" cmake --install "$pkgname/desktop/build" --prefix /usr
  install -d "$pkgdir/usr/share/rmpad/omarchy-plugin"
  cp -a "$pkgname/omarchy-plugin/jadon.rmpad" "$pkgdir/usr/share/rmpad/omarchy-plugin/"
}
