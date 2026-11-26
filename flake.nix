{
  description = "pi-config — pi agent skills/extensions/prompts (devshell provides age + skill deps)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      forSystem =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          devShells.default = pkgs.mkShell {
            packages = [
              pkgs.age # age + age-keygen (decrypt.sh / secret updates)
              pkgs.nodejs # searxng-search skill (Node 18+)
              pkgs.python3 # crawl4ai skill (JSON handling)
              pkgs.curl # crawl4ai skill
            ];
            shellHook = ''
              echo "pi-config devshell: age, nodejs, python3, curl"
              echo "run ./setup.sh to decrypt secrets and link skills"
            '';
          };
        };
    in
    {
      devShells.x86_64-linux = forSystem "x86_64-linux";
      devShells.aarch64-linux = forSystem "aarch64-linux";
      devShells.x86_64-darwin = forSystem "x86_64-darwin";
      devShells.aarch64-darwin = forSystem "aarch64-darwin";
    };
}
