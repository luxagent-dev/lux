export const CLI_RELEASES = {
  gh: {
    version: "2.106.0",
    repo: "cli/cli",
    assets: {
      amd64: {
        name: "gh_2.106.0_linux_amd64.tar.gz",
        sha256:
          "a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033",
      },
      arm64: {
        name: "gh_2.106.0_linux_arm64.tar.gz",
        sha256:
          "5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67",
      },
    },
  },
  stripe: {
    version: "1.55.15",
    repo: "stripe/stripe-cli",
    assets: {
      amd64: {
        name: "stripe_1.55.15_linux_x86_64.tar.gz",
        sha256:
          "c9210819dfd19b5e077a0617af7a6eaffd8fb7295477f764d84eeee39f4e7e45",
      },
      arm64: {
        name: "stripe_1.55.15_linux_arm64.tar.gz",
        sha256:
          "cf7bbda1ae637f8f8b1ed2fa80ede7694a5bd8f85c8847cb39a4c59990fba16c",
      },
    },
  },
  jq: {
    version: "1.8.2",
    repo: "jqlang/jq",
    assets: {
      amd64: {
        name: "jq-linux-amd64",
        sha256:
          "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f",
      },
      arm64: {
        name: "jq-linux-arm64",
        sha256:
          "8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309",
      },
    },
  },
} as const;
export const CLI_IDS = [
  `gh@${CLI_RELEASES.gh.version}`,
  `stripe@${CLI_RELEASES.stripe.version}`,
  `jq@${CLI_RELEASES.jq.version}`,
] as const;
export type CliId = (typeof CLI_IDS)[number];
export const CLI_BIN = "/workspace/lux-cli/bin";

export function cliLabel(id: CliId) {
  const [name, version] = id.split("@");
  return `${name === "stripe" ? "Stripe CLI" : name} ${version}`;
}
