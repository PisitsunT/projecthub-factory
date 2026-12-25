/** The download for a machine. Mac and Linux go by `uname -s` and `uname -m`, so the setup command can fill them in. */
export function assetName(platform: NodeJS.Platform = process.platform, arch: string = process.arch) {
  if (platform === "win32") return "factory-runner-windows-x64.exe";
  if (platform === "darwin") return `factory-runner-Darwin-${arch === "arm64" ? "arm64" : "x86_64"}`;
  return `factory-runner-Linux-${arch === "arm64" ? "aarch64" : "x86_64"}`;
}
