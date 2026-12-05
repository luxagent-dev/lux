FROM docker.io/library/node:24.19.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git gh podman sudo unzip libicu72 libssl3 zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g bun@1.4.5 vercel@66.6.0
RUN mkdir -p /opt/actions-runner && cd /opt/actions-runner \
    && curl -fsSL https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-x64-2.338.2.tar.gz -o runner.tgz \
    && echo 'baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40  runner.tgz' | sha256sum -c - \
    && tar -xzf runner.tgz && rm runner.tgz
ENV RUNNER_ALLOW_RUNASROOT=1 CONTAINER_HOST=unix:///run/podman/podman.sock
WORKDIR /opt/actions-runner
CMD ["bash", "-c", "while [ ! -f .ready ]; do sleep 1; done; exec ./run.sh"]
