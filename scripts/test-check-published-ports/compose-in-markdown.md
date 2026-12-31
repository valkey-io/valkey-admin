# Compose in Markdown

A line that the check must report ends with the report marker (see the test script).

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "8080:8080"  # expect: report
```

The ports block ends with the code block, so the next list is not ports:

- "8080:8080"

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - target: 8080  # expect: report
```

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
```
