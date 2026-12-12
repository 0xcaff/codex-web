{
  flake-utils,
  nixpkgs,
  ...
}:
let
  systems = [
    "aarch64-darwin"
    "x86_64-darwin"
    "aarch64-linux"
    "x86_64-linux"
  ];
in
flake-utils.lib.eachSystem systems (
  system:
  let
    pkgs = import nixpkgs { inherit system; };
    version = "0.177.1";
    platform =
      {
        aarch64-darwin = {
          npm = "darwin-arm64";
          hash = "sha256-cAXhDPQd3meZPbYwU748eRvlrh60vAm1vxO31rtJcFs=";
        };
        x86_64-darwin = {
          npm = "darwin-x64";
          hash = "sha256-oYLuvb1LPDFr6oBtYn6bgl5hIiFmHRqhNQy/AM55mo0=";
        };
        aarch64-linux = {
          npm = "linux-arm64";
          hash = "sha256-srvenmY2fsSZ2bWdvqwXV/VjSsLxxo9AxSqdyxqDJ1Y=";
        };
        x86_64-linux = {
          npm = "linux-x64";
          hash = "sha256-JrS3/c4SGewo3r7jIfoUctGCcsCKLKHI0EH4HdnCPrE=";
        };
      }
      .${system};
    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@openai/codex/-/codex-${version}-${platform.npm}.tgz";
      hash = platform.hash;
    };
  in
  {
    packages.codex =
      pkgs.runCommand "codex-${version}"
        {
          pname = "codex";
          inherit src version;
        }
        ''
          tar -xzf "$src"
          # Keep the package metadata and bundled resources beside bin for discovery.
          mkdir -p "$out"
          cp -R package/vendor/*/. "$out/"
        '';
  }
)
