FROM node:24-bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends git util-linux iproute2 passwd ca-certificates >/dev/null
# GitHub stand-in: the repository in the test's own folder.
RUN printf '[safe]\n directory = *\n[url "file:///fixtures/"]\n insteadOf = https://github.com/\n' >/etc/gitconfig
