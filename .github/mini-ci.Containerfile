FROM docker.io/library/node:24.19.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git gh podman python3 sudo unzip libicu72 libssl3 zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g bun@1.4.5 vercel@66.6.0
RUN curl -fsSL https://github.com/podman-container-tools/podman/releases/download/v4.9.3/podman-remote-static-linux_amd64.tar.gz -o /tmp/podman.tgz \
    && echo 'b21cad103bda0c71648e424b40730bb59e668fc5bb98ed17209c9b1c93880991  /tmp/podman.tgz' | sha256sum -c - \
    && tar -xzf /tmp/podman.tgz -C /tmp \
    && install /tmp/bin/podman-remote-static-linux_amd64 /usr/local/bin/podman \
    && rm -rf /tmp/podman.tgz /tmp/bin
RUN mkdir -p /opt/actions-runner && cd /opt/actions-runner \
    && curl -fsSL https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-x64-2.338.2.tar.gz -o runner.tgz \
    && echo 'baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40  runner.tgz' | sha256sum -c - \
    && tar -xzf runner.tgz && rm runner.tgz
ENV RUNNER_ALLOW_RUNASROOT=1 RUNNER_MANUALLY_TRAP_SIG=1 CONTAINER_HOST=unix:///run/podman/podman.sock
WORKDIR /opt/actions-runner
CMD ["bash", "-c", "while [ ! -f .ready ]; do sleep 1; done; exec ./run.sh"]
