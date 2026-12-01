// Published platform packages, in publish order. One entry per @steamfield/foreman-<id> package.
module.exports = [
  { id: "darwin-arm64", os: "darwin", cpu: "arm64", bunTarget: "bun-darwin-arm64", binary: "foreman" },
  { id: "darwin-x64", os: "darwin", cpu: "x64", bunTarget: "bun-darwin-x64", binary: "foreman" },
  { id: "linux-x64", os: "linux", cpu: "x64", bunTarget: "bun-linux-x64", binary: "foreman" },
  { id: "linux-arm64", os: "linux", cpu: "arm64", bunTarget: "bun-linux-arm64", binary: "foreman" },
  { id: "win32-x64", os: "win32", cpu: "x64", bunTarget: "bun-windows-x64", binary: "foreman.exe" },
];
