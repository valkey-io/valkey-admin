# Compose in Markdown

A line that the check must report ends with the report marker (see the test script).

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "8080:8080"  # expect: report
```

A list in prose is reported too, because the check does not know that the
list is not compose:

- "8080:8080"  <!-- expect: report -->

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
      PORT: 8080
```

~~~yaml
    ports:
      - "8080:8080"  # expect: report
~~~

A table of variables is not a mapping:

| Variable | Default |
|---|---|
| `PORT` | `8080` |
| PORT | 8080 |
