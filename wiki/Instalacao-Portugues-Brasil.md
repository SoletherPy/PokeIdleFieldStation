# Instalação

## Requisitos

- Versões pré-compiladas: não exigem Node.js nem Git.
- Execução pelo código: Node.js 22+ e npm.
- Atualizações automáticas: Windows e AppImage Linux.
- macOS: atualização manual.

## Windows

Baixe o instalador NSIS da página de Releases, execute-o e abra o PokeIdle Field Station. O instalador não é assinado.

## macOS

Baixe o DMG para Intel (`x64`) ou Apple Silicon (`arm64`), abra-o e mova o app para Aplicativos. Os pacotes não são assinados nem notariados.

## Linux

```bash
chmod +x PokeIdle-Field-Station-*.AppImage
./PokeIdle-Field-Station-*.AppImage
```

## Pelo código-fonte

```bash
npm ci
npm start
```

Os dados ficam em `%APPDATA%` no Windows, `Application Support` no macOS ou `.config` no Linux.
