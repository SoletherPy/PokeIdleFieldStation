# Instalación

## Requisitos

- Versiones compiladas: no necesitan Node.js ni Git.
- Desarrollo desde el código: Node.js 22+ y npm.
- Actualizaciones automáticas: Windows y AppImage de Linux.
- macOS: descarga y actualización manual.

## Windows

Descarga el instalador NSIS desde GitHub Releases, ejecútalo y abre PokeIdle Field Station. El instalador no está firmado.

## macOS

Descarga la DMG para Intel (`x64`) o Apple Silicon (`arm64`), ábrela y mueve la aplicación a Aplicaciones. Estas versiones no están firmadas ni notarizadas.

## Linux

```bash
chmod +x PokeIdle-Field-Station-*.AppImage
./PokeIdle-Field-Station-*.AppImage
```

## Desde el código fuente

```bash
npm ci
npm start
```

Los datos se guardan en `%APPDATA%` en Windows, `Application Support` en macOS o `.config` en Linux.
