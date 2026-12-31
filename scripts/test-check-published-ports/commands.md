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
docker run -p 8080/tcp valkey/valkey-admin  # expect: report
docker run -p8080 valkey/valkey-admin  # expect: report
docker run -p 0.0.0.0:8080:8080 valkey/valkey-admin  # expect: report
docker run -p :8080:8080 valkey/valkey-admin  # expect: report
docker run -p [::]:8080:8080 valkey/valkey-admin  # expect: report
docker run -p 192.168.1.5:8080:8080 valkey/valkey-admin  # expect: report
docker run -p 0.0.0.0::8080 valkey/valkey-admin  # expect: report
docker run -p 8080-8081:8080-8081 valkey/valkey-admin  # expect: report
docker run -p 8000-8090:8000-8090 valkey/valkey-admin  # expect: report
docker run -p 127.0.0.1:9000:9000 -p 8080:8080 valkey/valkey-admin  # expect: report
docker run -p 127.0.0.1:8080:8080 -p 0.0.0.0:8080:8080 valkey/valkey-admin  # expect: report
docker run -P valkey/valkey-admin  # expect: report
docker run -dP valkey/valkey-admin  # expect: report
docker run -itP valkey/valkey-admin  # expect: report
docker run --publish-all valkey/valkey-admin  # expect: report
docker run --publish-all=true valkey/valkey-admin  # expect: report
docker run -d --name valkey-admin -e A=1 -p 8080:8080 valkey/valkey-admin  # expect: report
docker container run -p 8080:8080 valkey/valkey-admin  # expect: report
docker create -p 8080:8080 valkey/valkey-admin  # expect: report
podman run -p 8080:8080 valkey/valkey-admin  # expect: report
sudo docker run -p 8080:8080 valkey/valkey-admin  # expect: report
$ docker run -d -p 8080:8080 valkey/valkey-admin  # expect: report
docker compose run -p 8080:8080 app  # expect: report
```

A command that is not the first on its line (review comment, round 2):

```bash
docker pull valkey/valkey-admin && docker run -p 8080:8080 valkey/valkey-admin  # expect: report
FOO=1 docker run -p 8080:8080 valkey/valkey-admin  # expect: report
docker --context foo run -p 8080:8080 valkey/valkey-admin  # expect: report
cd /tmp; docker run -p 8080:8080 valkey/valkey-admin  # expect: report
true || docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

The same forms with a rule that needs `docker` in the command, where `docker`
is not the first word:

```bash
docker pull valkey/valkey-admin && docker run -p 8080 valkey/valkey-admin  # expect: report
FOO=1 docker run -P valkey/valkey-admin  # expect: report
docker --context foo run --publish 8080 valkey/valkey-admin  # expect: report
```

A # in a quoted value is not a comment:

```bash
docker run -e "NOTE= #1" -p 8080:8080 valkey/valkey-admin  # expect: report
docker run -e 'NOTE= #1' -p 8080:8080 valkey/valkey-admin  # expect: report
```

A variable in the mapping (review comment, round 2):

```bash
docker run -p ${PORT:-8080}:8080 valkey/valkey-admin  # expect: report
docker run -p $PORT:8080 valkey/valkey-admin  # expect: report
docker run -p ${HOST_IP}:8080:8080 valkey/valkey-admin  # expect: report
docker run -p "${HOST_IP:-0.0.0.0}:8080:8080" valkey/valkey-admin  # expect: report
```

A variable as the container port can be 8080, so it counts as 8080. A
variable as the host address can be any address, also when its default is
loopback. These are the cases of the review by CodingDutchman and the forms
near them:

```bash
docker run -p 8080:${PORT:-8080} valkey/valkey-admin  # expect: report
docker run -p ${P:-8080}:${C:-8080} valkey/valkey-admin  # expect: report
docker run -p 8080:${C-8080} valkey/valkey-admin  # expect: report
docker run -p 8080:$C valkey/valkey-admin  # expect: report
docker run -p 8080:${C} valkey/valkey-admin  # expect: report
docker run -p 4318:${OTEL_PORT} valkey/valkey-admin  # expect: report
docker run -p ${C:-8080} valkey/valkey-admin  # expect: report
docker run -p $C valkey/valkey-admin  # expect: report
docker run -p$C valkey/valkey-admin  # expect: report
docker run -p "${C:-8080}/tcp" valkey/valkey-admin  # expect: report
docker run -p ${HOST:-127.0.0.1}:8080:8080 valkey/valkey-admin  # expect: report
docker run -p ${HOST:+0.0.0.0}:8080:8080 valkey/valkey-admin  # expect: report
docker run -p ${HOST}::8080 valkey/valkey-admin  # expect: report
```

Variables that do not publish on all interfaces:

```bash
docker run -p 127.0.0.1:${PORT:-8080}:8080 valkey/valkey-admin
docker run -p 127.0.0.1:${P}:${C} valkey/valkey-admin
docker run -p 127.0.0.1:8080:${C:-8080} valkey/valkey-admin
docker run -p [::1]:$P:$C valkey/valkey-admin
docker run -e PORT=$PORT valkey/valkey-admin
echo $PORT
echo "${PORT:-8080}"
```

A word with many colons is reported only when its first parts look like an
IPv6 address:

```bash
docker run -p ::ffff:10.0.0.1:8080:8080 valkey/valkey-admin  # expect: report
docker run -p fe80::1:8080:8080 valkey/valkey-admin  # expect: report
```

```yaml
Resource:
  - !Sub "arn:aws:elasticache:${AWS::Region}:${AWS::AccountId}:user:${ValkeyIAMUser}"
  - !Sub "arn:aws:elasticache:${AWS::Region}:${AWS::AccountId}:replicationgroup:${ValkeyCluster}"
  - arn:aws:elasticache:us-east-1:123456789012:user:8080
  - arn:aws:service:us-east-1:123456789012:8080
```

A variable alone on a line that is not a list item is not a mapping:

```yaml
services:
  valkey-admin:
    command:
      $START_COMMAND
    entrypoint:
      ${ENTRYPOINT}
```

A command on many lines. The check reports the line with the mapping. A
comment after `\` ends the command, so the marker can only be on the last
line, and the mapping is on that line here:

```bash
docker run -d --name valkey-admin \
  -e DEPLOYMENT_MODE=Web \
  -p 8080:8080  # expect: report
```

`-p` with its value on the next line (review comment, round 2):

```bash
docker run -d --name valkey-admin -p \
  8080 valkey/valkey-admin  # expect: report
```

A `-p` line of a command that the example does not show from its start:

```bash
  -p 8080:8080  # expect: report
  --publish 8080:8080  # expect: report
  -p 8080  # expect: report
  -p 127.0.0.1:8080:8080
```

## Reported on purpose

The check does not know which command a word belongs to. These lines do not
publish the port, but a wrong report is safer than a missed one. Use an allow
comment for them.

```bash
docker ps -p 8080:8080  # expect: report
docker run valkey/valkey-admin node server.js -p 8080:8080  # expect: report
docker run -e MAPPING=8080:8080 valkey/valkey-admin  # expect: report
docker run -p [0:0:0:0:0:0:0:1]:8080:8080 valkey/valkey-admin  # expect: report
```

## Good: loopback, or another container port

```console
docker run -p 127.0.0.1:8080:8080 valkey/valkey-admin
docker run -p "127.0.0.1:8080:8080" valkey/valkey-admin
docker run -p 127.0.0.1:8080:8080/tcp valkey/valkey-admin
docker run -p=127.0.0.1:8080:8080 valkey/valkey-admin
docker run -p 127.0.0.2:8080:8080 valkey/valkey-admin
docker run -p 127.0.0.1::8080 valkey/valkey-admin
docker run -p 127.0.0.1:8080-8081:8080-8081 valkey/valkey-admin
docker run -p [::1]:8080:8080 valkey/valkey-admin
docker run -p [::1]::8080 valkey/valkey-admin
docker run -p 127.0.0.1:${PORT:-8080}:8080 valkey/valkey-admin
docker run -p "127.0.0.1:${PORT:-8080}:8080" valkey/valkey-admin
docker run -p 127.0.0.1:$PORT:8080 valkey/valkey-admin
docker run -p 127.0.0.1:8080:8080 -p 4318:4318 valkey/valkey-admin
docker run -p 4318:4318 -p 8889:8889 otel/opentelemetry-collector-contrib
docker run -p 8080:80 nginx
docker run -p 18080:18080 valkey/valkey-admin
docker run -p 127.0.0.1:8080:8080 valkey/valkey-admin  # not -p 8080:8080
docker run --publish-all=false valkey/valkey-admin
docker run --expose 8080 valkey/valkey-admin
docker run -it --rm valkey/valkey-admin
docker run -d --name valkey-admin \
  -p 127.0.0.1:8080:8080 \
  -e DEPLOYMENT_MODE=Web \
  valkey/valkey-admin
docker run -d --name valkey-admin -p \
  127.0.0.1:8080:8080 valkey/valkey-admin
PORT=8080 npm start
curl http://localhost:8080/
curl http://127.0.0.1:8080/health
export VALKEY_ADMIN_URL=ws://localhost:8080
open http://localhost:8080
curl http://0.0.0.0:8080
curl http://10.0.0.5:8080/health
curl http://[::]:8080
ssh -L 8080:localhost:8080 ec2-user@host
ssh -L 127.0.0.1:8080:localhost:8080 ec2-user@host
kubectl port-forward -n valkey svc/valkey-admin-app 8080:8080
kubectl port-forward svc/valkey-admin-app "$forward_port:8080"
lsof -nP -iTCP:8080 -sTCP:LISTEN
ss -ltn 'sport = :8080'
netstat -an | grep :8080
grep -p 8080 file.txt
```

Reported, because these forms listen on all interfaces:

```bash
kubectl port-forward --address 0.0.0.0 svc/valkey-admin-app 8080:8080  # expect: report
ssh -L 0.0.0.0:8080:localhost:8080 ec2-user@host  # expect: report
ssh -L *:8080:localhost:8080 ec2-user@host  # expect: report
```
