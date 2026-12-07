# Personal git source package: build and install rmHub with CMake against private Qt.
build() {
  cmake -B build -S "$pkgname" -G Ninja -DCMAKE_BUILD_TYPE=Release
  cmake --build build
}

package() {
  DESTDIR="$pkgdir" cmake --install build --prefix /usr
}
