{
  description = "pi-config — pi agent skills/extensions/prompts (devshell provides age)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      forSystem =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};

          # wrapper so `nix run .#setup` has age on PATH
          setupBin =
            pkgs.writeShellScriptBin {
              name = "pi-config-setup";
              nativeBuildInputs = [ pkgs.age ];
            }
            ''
              exec "${./setup.sh}" "$@"
            '';
        in
        {
          devShell = pkgs.mkShell {
            packages = [
              pkgs.age # age + age-keygen (decrypt.sh / secret updates)
            ];
            shellHook = ''
              echo "pi-config devshell: age"
              echo "run ./setup.sh (or: nix run .#setup) to decrypt secrets and link skills"
            '';
          };

          setupApp = {
            type = "app";
            drv = setupBin;
            program = "${setupBin}/bin/pi-config-setup";
          };
        };
    in
    {
      devShells.x86_64-linux.default = (forSystem "x86_64-linux").devShell;
      devShells.aarch64-linux.default = (forSystem "aarch64-linux").devShell;
      apps.x86_64-linux.setup = (forSystem "x86_64-linux").setupApp;
      apps.aarch64-linux.setup = (forSystem "aarch64-linux").setupApp;
    };
}
