# Docker Deployment

Run Valkey Admin using Docker Compose.

## Docker Compose

Create a `docker-compose.yml`:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
    restart: unless-stopped
```

Web mode has no authentication. `127.0.0.1:8080:8080` publishes the port on loopback only. Remove `127.0.0.1` only when an authenticating proxy or a network rule controls access to the host. See [Docker Deployment](https://valkey-admin.valkey.io/deployment/docker/).

Start the service:

```bash
docker compose up -d
```

Open `http://localhost:8080` and add a connection to your Valkey instance through the UI.

## With Metrics Collection

The collector features come from a [collector file](https://valkey-admin.valkey.io/configuration/collectors/). Mount it, and give each collector password as an environment variable or a file:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      VALKEY_ADMIN_COLLECTORS_FILE: /etc/valkey-admin/collectors.yml
      PROD_COLLECTOR_PASSWORD: ${PROD_COLLECTOR_PASSWORD}
      DATA_DIR: /data
    volumes:
      - ./collectors.yml:/etc/valkey-admin/collectors.yml:ro
      - valkey-admin-data:/data
volumes:
  valkey-admin-data:
```

```yaml
# collectors.yml
collectors:
  - name: prod
    seed: { host: my-valkey-host.example.com, port: 6379 }
    tls: { enabled: true }
    auth: { type: password, username: va_collector, passwordEnv: PROD_COLLECTOR_PASSWORD }
```

## Custom Metrics Configuration

The `settings` block of a collector entry sets the collection and retention settings of that collector. To change the defaults of all collectors, mount a custom `config.yml`:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      CONFIG_PATH: /app/custom-config.yml
    volumes:
      - ./my-config.yml:/app/custom-config.yml:ro
    restart: unless-stopped
```

See [apps/metrics/config.yml](../apps/metrics/config.yml) for the default configuration and available options.

## Configuration Reference

See the [Configuration](../README.md#configuration) section in the README for all available environment variables.
