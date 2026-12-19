# Target Isolation

Rootless Podman reduces host privilege but is not a VM boundary: containers still share the host kernel. Use it as defense in depth for trusted workloads; run potentially hostile repositories in a disposable VM or separate worker.

## Podman Policy

- Run Podman rootless and fail closed if the worker is root or cannot enforce required limits.
- Give each target its own pod and network. Containers in a pod share a network namespace; never place Bedbug's worker or another target in that pod.
- Do not use privileged mode, host namespaces/network, devices, the Podman socket, host home directories, or host environment passthrough. Drop capabilities, retain the default seccomp and SELinux confinement, and enable no-new-privileges.
- Mount only the target checkout, read-only at runtime. Keep generated files in a separate workspace; never mount secrets or writable host paths into target containers. Exclude `.env` and credentials from build contexts.
- Prefer a read-only root filesystem with explicitly bounded temporary writable paths. Set CPU, memory, process, and time limits; verify cgroup support before starting the workload. Bound workspace size and retention separately.
- Bind any probe port to loopback on an ephemeral host port. Keep build and runtime networks separate. Use an internal network when the API needs no egress; if egress is required, enforce destination allowlists outside Podman's bridge because rootless networking alone is not a domain allowlist. Do not fall back silently to unrestricted egress.
- Run documentation URL checks through a restricted egress client. Reject loopback, private, link-local, and metadata-service addresses after DNS resolution and on every redirect; do not let target-controlled URLs reach Bedbug's host services.
- Treat Dockerfiles, startup commands, docs examples, and agent output as untrusted input. Never run their commands on the host. Build without secrets, restrict build networking, capture bounded logs, and remove only resources labeled for that run.

Pod support and rootless cgroup/network behavior vary by host. Check the actual Podman capabilities at startup and report unavailable controls rather than implying isolation. For hostile targets, require the VM worker instead of weakening these defaults.

References: [Rootless Podman](https://github.com/containers/podman/blob/main/docs/tutorials/rootless_tutorial.md) · [podman run](https://docs.podman.io/en/latest/markdown/podman-run.1.html) · [podman pod create](https://docs.podman.io/en/latest/markdown/podman-pod-create.1.html) · [podman network create](https://docs.podman.io/en/latest/markdown/podman-network-create.1.html)
