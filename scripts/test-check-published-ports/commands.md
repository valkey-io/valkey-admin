# Command cases

A line that the check must report ends with the report marker (see the test script).

## Bad: no host address, or an address that is not loopback

```console
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
docker run -p "8080:8080" valkey/valkey-admin  # expect: report
docker run -p '8080:8080' valkey/valkey-admin  # expect: report
docker run -p 8080:8080/tcp valkey/valkey-admin  # expect: report
docker run -p "8080:8080/tcp" valkey/valkey-admin  # expect: report
docker run -p=8080:8080 valkey/valkey-admin  # expect: report
docker run -p8080:8080 valkey/valkey-admin  # expect: report
docker run --publish 8080:8080 valkey/valkey-admin  # expect: report
docker run --publish=8080:8080 valkey/valkey-admin  # expect: report
docker run -dp 8080:8080 valkey/valkey-admin  # expect: report
docker run -p 9090:8080 valkey/valkey-admin  # expect: report
docker run -p 8080 valkey/valkey-admin  # expect: report
docker run -p 0.0.0.0:8080:8080 valkey/valkey-admin  # expect: report
docker run -p :8080:8080 valkey/valkey-admin  # expect: report
docker run -p [::]:8080:8080 valkey/valkey-admin  # expect: report
docker run -p 192.168.1.5:8080:8080 valkey/valkey-admin  # expect: report
docker run -p 0.0.0.0::8080 valkey/valkey-admin  # expect: report
docker run -p 8080-8081:8080-8081 valkey/valkey-admin  # expect: report
docker run -p 127.0.0.1:9000:9000 -p 8080:8080 valkey/valkey-admin  # expect: report
docker run -P valkey/valkey-admin  # expect: report
docker run -dP valkey/valkey-admin  # expect: report
docker run --publish-all valkey/valkey-admin  # expect: report
docker run -d --name valkey-admin -e A=1 -p 8080:8080 valkey/valkey-admin  # expect: report
docker container run -p 8080:8080 valkey/valkey-admin  # expect: report
docker create -p 8080:8080 valkey/valkey-admin  # expect: report
podman run -p 8080:8080 valkey/valkey-admin  # expect: report
sudo docker run -p 8080:8080 valkey/valkey-admin  # expect: report
$ docker run -d -p 8080:8080 valkey/valkey-admin  # expect: report
```

A command on many lines:

```bash
docker run -d --name valkey-admin \
  -e DEPLOYMENT_MODE=Web \
  -p 8080:8080 valkey/valkey-admin  # expect: report
```

A `-p` line of a command that the example does not show from its start:

```bash
  -p 8080:8080  # expect: report
  --publish 8080:8080  # expect: report
  -p 127.0.0.1:8080:8080
```

## Good: loopback, or another container port

```console
docker run -p 127.0.0.1:8080:8080 valkey/valkey-admin
docker run -p "127.0.0.1:8080:8080" valkey/valkey-admin
docker run -p 127.0.0.1:8080:8080/tcp valkey/valkey-admin
docker run -p=127.0.0.1:8080:8080 valkey/valkey-admin
docker run -p 127.0.0.2:8080:8080 valkey/valkey-admin
docker run -p 127.0.0.1::8080 valkey/valkey-admin
docker run -p [::1]:8080:8080 valkey/valkey-admin
docker run -p 127.0.0.1:8080:8080 -p 4318:4318 valkey/valkey-admin
docker run -p 4318:4318 -p 8889:8889 otel/opentelemetry-collector-contrib
docker run -p 8080:80 nginx
docker run -p 18080:18080 valkey/valkey-admin
docker run -it --rm valkey/valkey-admin
docker run -d --name valkey-admin \
  -p 127.0.0.1:8080:8080 \
  -e DEPLOYMENT_MODE=Web \
  valkey/valkey-admin
docker ps -p 8080:8080
```
