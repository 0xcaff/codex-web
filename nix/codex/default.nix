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
    version = "0.176.0-alpha.10";
    platform =
      {
        aarch64-darwin = {
          npm = "darwin-arm64";
          hash = "sha256-QaSeFdQaSq6+VqHdelX/Eu7jeBG8X3KQy9j/Er4W6bo=";
        };
        x86_64-darwin = {
          npm = "darwin-x64";
          hash = "sha256-vUGqZpTl3sF8oYHKRLG0CHsls/3hAGxtrK2jsh/+PDY=";
        };
        aarch64-linux = {
          npm = "linux-arm64";
          hash = "sha256-wU8QGK/RaMDEg61ZjdXP0NyeH+dvpZdeUgLrncCpd+k=";
        };
        x86_64-linux = {
          npm = "linux-x64";
          hash = "sha256-1Ca1H1nSl6vgA9tIm+5sCGM6nm/TqOmkDH3GGCcIAu8=";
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
