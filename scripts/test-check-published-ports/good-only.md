# Good lines only

The check must report nothing in this file and exit 0.

```bash
docker run -d --name valkey-admin -p 127.0.0.1:8080:8080 valkey/valkey-admin
docker run -p "127.0.0.1:${PORT:-8080}:8080" valkey/valkey-admin
ssh -L 8080:localhost:8080 ec2-user@host
kubectl port-forward -n valkey svc/valkey-admin-app 8080:8080
curl http://localhost:8080/health
```

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
      - "[::1]:8080:8080"
    environment:
      PORT: 8080
```

Open `http://localhost:8080`. Do not use `-p 8080:8080`.
