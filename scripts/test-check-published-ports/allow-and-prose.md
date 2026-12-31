# Allow comments and prose

A line that the check must report ends with the report marker (see the test script).

Prose in backticks is not a command: `-p 8080:8080` publishes the port on all
interfaces, and so does the compose entry `ports: "8080:8080"`.

(or `ports: "127.0.0.1:8080:8080"`).

The comment allows the next command, which starts within 3 lines:

```yaml
UserData:
  Fn::Base64: |
    #!/bin/bash
    # The ALB connects to the instance address (published-port-check: allow).
    docker run -d --name valkey-admin \
      -p 8080:8080 \
      valkey/valkey-admin
```

The comment allows one command only:

```bash
# Behind the ALB only (published-port-check: allow).
docker run -p 8080:8080 valkey/valkey-admin
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

A comment more than 3 lines before the command does not allow it:

```bash
# (published-port-check: allow)
echo one
echo two
echo three
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

The comment allows a compose item:

```yaml
    ports:
      # Behind a proxy on the host (published-port-check: allow).
      - "8080:8080"
      - "8080:8080"  # expect: report
```
