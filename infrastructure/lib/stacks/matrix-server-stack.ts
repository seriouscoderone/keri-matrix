import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import { Construct } from "constructs";
import { RESOURCE_SLUGS, PORTS, DOCKER, INSTANCE_PATHS } from "../config/constants";

export interface MatrixServerStackProps extends cdk.StackProps {
  domainName: string;
  hostedZoneId: string;
  certbotEmail: string;
  instanceType: string;
  volumeSizeGb: number;
  sshKeyName: string;
  environment: string;
}

export class MatrixServerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MatrixServerStackProps) {
    super(scope, id, props);

    const {
      domainName,
      hostedZoneId,
      certbotEmail,
      instanceType,
      volumeSizeGb,
      sshKeyName,
      environment,
    } = props;

    // Derive server_name by stripping first subdomain label
    // e.g. "matrix.seriouscoder.one" -> "seriouscoder.one"
    const serverName = domainName.split(".").slice(1).join(".");

    const isProd = environment === "prod";
    const removalPolicy = isProd
      ? cdk.RemovalPolicy.RETAIN
      : cdk.RemovalPolicy.DESTROY;

    // ===================================================================
    // Default VPC
    // ===================================================================

    const vpc = ec2.Vpc.fromLookup(this, RESOURCE_SLUGS.VPC, {
      isDefault: true,
    });

    // ===================================================================
    // Security Group
    // ===================================================================

    const sg = new ec2.SecurityGroup(this, RESOURCE_SLUGS.SECURITY_GROUP, {
      vpc,
      description: "Matrix Synapse server security group",
      allowAllOutbound: true,
    });

    sg.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(PORTS.HTTP),
      "HTTP for certbot ACME challenge"
    );
    sg.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(PORTS.HTTPS),
      "HTTPS for Matrix client API"
    );
    sg.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(PORTS.MATRIX_FEDERATION),
      "Matrix federation"
    );

    if (sshKeyName) {
      sg.addIngressRule(
        ec2.Peer.anyIpv4(),
        ec2.Port.tcp(PORTS.SSH),
        "SSH access (key-pair provided)"
      );
    }

    // ===================================================================
    // IAM Role - SSM Session Manager + CloudWatch
    // ===================================================================

    const role = new iam.Role(this, RESOURCE_SLUGS.INSTANCE_ROLE, {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonSSMManagedInstanceCore"
        ),
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "CloudWatchAgentServerPolicy"
        ),
      ],
    });

    // ===================================================================
    // EC2 Instance
    // ===================================================================

    const machineImage = ec2.MachineImage.latestAmazonLinux2023();

    const instance = new ec2.Instance(this, RESOURCE_SLUGS.INSTANCE, {
      vpc,
      instanceType: new ec2.InstanceType(instanceType),
      machineImage,
      securityGroup: sg,
      role,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(volumeSizeGb, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
      requireImdsv2: true,
      ...(sshKeyName ? { keyName: sshKeyName } : {}),
    });

    instance.applyRemovalPolicy(removalPolicy);

    // ===================================================================
    // UserData - Bootstrap Matrix Synapse
    // ===================================================================

    instance.addUserData(generateUserData(domainName, serverName, certbotEmail));

    // ===================================================================
    // Elastic IP
    // ===================================================================

    const eip = new ec2.CfnEIP(this, RESOURCE_SLUGS.EIP, {
      domain: "vpc",
    });

    new ec2.CfnEIPAssociation(this, `${RESOURCE_SLUGS.EIP}-assoc`, {
      allocationId: eip.attrAllocationId,
      instanceId: instance.instanceId,
    });

    // ===================================================================
    // Route53 DNS
    // ===================================================================

    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(
      this,
      "HostedZone",
      {
        hostedZoneId,
        zoneName: serverName,
      }
    );

    new route53.ARecord(this, "MatrixDnsRecord", {
      zone: hostedZone,
      recordName: domainName,
      target: route53.RecordTarget.fromIpAddresses(eip.attrPublicIp),
      ttl: cdk.Duration.minutes(5),
    });

    // ===================================================================
    // CloudWatch Auto-Recovery
    // ===================================================================

    const recoveryAlarm = new cloudwatch.Alarm(
      this,
      RESOURCE_SLUGS.RECOVERY_ALARM,
      {
        metric: new cloudwatch.Metric({
          namespace: "AWS/EC2",
          metricName: "StatusCheckFailed_System",
          dimensionsMap: { InstanceId: instance.instanceId },
          period: cdk.Duration.minutes(1),
          statistic: "Maximum",
        }),
        threshold: 1,
        evaluationPeriods: 2,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        alarmDescription: "Auto-recover Matrix instance on system failure",
      }
    );

    recoveryAlarm.addAlarmAction(
      new cw_actions.Ec2Action(cw_actions.Ec2InstanceAction.RECOVER)
    );

    // ===================================================================
    // Outputs
    // ===================================================================

    new cdk.CfnOutput(this, "InstanceId", {
      value: instance.instanceId,
      description: "EC2 instance ID",
    });

    new cdk.CfnOutput(this, "PublicIp", {
      value: eip.attrPublicIp,
      description: "Elastic IP address",
    });

    new cdk.CfnOutput(this, "MatrixDomain", {
      value: `https://${domainName}`,
      description: "Matrix homeserver URL",
    });

    new cdk.CfnOutput(this, "SSMCommand", {
      value: `aws ssm start-session --target ${instance.instanceId}`,
      description: "SSM Session Manager connect command",
    });

    new cdk.CfnOutput(this, "FederationTestUrl", {
      value: `https://federationtester.matrix.org/#${domainName}`,
      description: "Matrix federation tester URL",
    });

    new cdk.CfnOutput(this, "SetupLog", {
      value: `aws ssm start-session --target ${instance.instanceId} --document-name AWS-StartInteractiveCommand --parameters command="tail -f ${INSTANCE_PATHS.SETUP_LOG}"`,
      description: "Command to tail setup log via SSM",
    });
  }
}

// =====================================================================
// UserData Script Generator
// =====================================================================

function generateUserData(
  domainName: string,
  serverName: string,
  certbotEmail: string
): string {
  return `#!/bin/bash
set -euo pipefail
exec > >(tee -a ${INSTANCE_PATHS.SETUP_LOG}) 2>&1
echo "=== Matrix Synapse setup started at $(date) ==="

# -------------------------------------------------------------------
# 1. System packages
# -------------------------------------------------------------------
dnf update -y
dnf install -y docker git

systemctl enable docker
systemctl start docker

# Docker Compose v2 as CLI plugin
DOCKER_COMPOSE_VERSION="v2.32.4"
mkdir -p /usr/local/lib/docker/cli-plugins
curl -SL "https://github.com/docker/compose/releases/download/\${DOCKER_COMPOSE_VERSION}/docker-compose-linux-$(uname -m)" \
  -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# Certbot
dnf install -y certbot

# -------------------------------------------------------------------
# 2. Directory structure
# -------------------------------------------------------------------
MATRIX_DIR="${INSTANCE_PATHS.MATRIX_ROOT}"
mkdir -p "\${MATRIX_DIR}"/{nginx,synapse}
mkdir -p ${INSTANCE_PATHS.CERTBOT_WEBROOT}

# -------------------------------------------------------------------
# 3. Generate secrets
# -------------------------------------------------------------------
POSTGRES_PASSWORD=$(openssl rand -hex 32)
REGISTRATION_SECRET=$(openssl rand -hex 32)
MACAROON_SECRET=$(openssl rand -hex 32)
FORM_SECRET=$(openssl rand -hex 32)

# -------------------------------------------------------------------
# 4. Write .env
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/.env" <<ENVEOF
POSTGRES_PASSWORD=\${POSTGRES_PASSWORD}
ENVEOF
chmod 600 "\${MATRIX_DIR}/.env"

# -------------------------------------------------------------------
# 5. Write docker-compose.yml
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/docker-compose.yml" <<'COMPOSEEOF'
services:
  postgres:
    image: ${DOCKER.POSTGRES_IMAGE}
    restart: unless-stopped
    env_file: .env
    environment:
      POSTGRES_DB: synapse
      POSTGRES_USER: synapse
      POSTGRES_INITDB_ARGS: "--encoding='UTF8' --lc-collate='C' --lc-ctype='C'"
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U synapse"]
      interval: 5s
      timeout: 5s
      retries: 5
    networks:
      - matrix-net

  synapse:
    image: ${DOCKER.SYNAPSE_IMAGE}
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
    volumes:
      - synapse-data:/data
      - ./synapse/homeserver.yaml:/data/homeserver.yaml:ro
      - ./synapse/log.config:/data/log.config:ro
    networks:
      - matrix-net

  nginx:
    image: ${DOCKER.NGINX_IMAGE}
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "8448:8448"
    volumes:
      - ./nginx/matrix.conf:/etc/nginx/conf.d/default.conf:ro
      - /etc/letsencrypt:/etc/letsencrypt:ro
      - /var/www/certbot:/var/www/certbot:ro
    depends_on:
      - synapse
    networks:
      - matrix-net

volumes:
  postgres-data:
  synapse-data:

networks:
  matrix-net:
    driver: bridge
COMPOSEEOF

# -------------------------------------------------------------------
# 6. Write homeserver.yaml
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/synapse/homeserver.yaml" <<SYNAPSEEOF
server_name: "${serverName}"
public_baseurl: "https://${domainName}/"
pid_file: /data/homeserver.pid

listeners:
  - port: ${PORTS.SYNAPSE_INTERNAL}
    tls: false
    type: http
    x_forwarded: true
    resources:
      - names: [client, federation]
        compress: false

database:
  name: psycopg2
  args:
    user: synapse
    password: "\${POSTGRES_PASSWORD}"
    database: synapse
    host: postgres
    port: ${PORTS.POSTGRES_INTERNAL}
    cp_min: 5
    cp_max: 10

log_config: "/data/log.config"

media_store_path: /data/media_store
max_upload_size: 50M

registration_shared_secret: "\${REGISTRATION_SECRET}"
macaroon_secret_key: "\${MACAROON_SECRET}"
form_secret: "\${FORM_SECRET}"

signing_key_path: "/data/signing.key"
trusted_key_servers:
  - server_name: "matrix.org"

enable_registration: false

suppress_key_server_warning: true
SYNAPSEEOF

# -------------------------------------------------------------------
# 7. Write log.config
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/synapse/log.config" <<'LOGEOF'
version: 1

formatters:
  precise:
    format: '%(asctime)s - %(name)s - %(lineno)d - %(levelname)s - %(request)s - %(message)s'

handlers:
  console:
    class: logging.StreamHandler
    formatter: precise

loggers:
  synapse.storage.SQL:
    level: WARNING

root:
  level: INFO
  handlers: [console]

disable_existing_loggers: false
LOGEOF

# -------------------------------------------------------------------
# 8. Write initial nginx config (HTTP-only for certbot)
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/nginx/matrix.conf" <<NGINXINITEOF
server {
    listen 80;
    server_name ${domainName};

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 200 'Setting up Matrix server...';
        add_header Content-Type text/plain;
    }
}
NGINXINITEOF

# -------------------------------------------------------------------
# 9. Start nginx for certbot challenge
# -------------------------------------------------------------------
cd "\${MATRIX_DIR}"
docker compose up -d nginx
sleep 5

# -------------------------------------------------------------------
# 10. Obtain TLS certificate
# -------------------------------------------------------------------
echo "=== Requesting TLS certificate ==="
certbot certonly \\
  --webroot \\
  --webroot-path=${INSTANCE_PATHS.CERTBOT_WEBROOT} \\
  --domain ${domainName} \\
  --email ${certbotEmail} \\
  --agree-tos \\
  --non-interactive

# -------------------------------------------------------------------
# 11. Replace nginx config with full TLS version
# -------------------------------------------------------------------
cat > "\${MATRIX_DIR}/nginx/matrix.conf" <<NGINXFULLEOF
server {
    listen 80;
    server_name ${domainName};

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://\\$host\\$request_uri;
    }
}

server {
    listen 443 ssl;
    listen 8448 ssl;
    server_name ${domainName};

    ssl_certificate /etc/letsencrypt/live/${domainName}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domainName}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;

    client_max_body_size 50M;

    location /_matrix {
        proxy_pass http://synapse:${PORTS.SYNAPSE_INTERNAL};
        proxy_set_header X-Forwarded-For \\$remote_addr;
        proxy_set_header X-Forwarded-Proto \\$scheme;
        proxy_set_header Host \\$host;
    }

    location /_synapse/client {
        proxy_pass http://synapse:${PORTS.SYNAPSE_INTERNAL};
        proxy_set_header X-Forwarded-For \\$remote_addr;
        proxy_set_header X-Forwarded-Proto \\$scheme;
        proxy_set_header Host \\$host;
    }

    location /.well-known/matrix/client {
        default_type application/json;
        add_header Access-Control-Allow-Origin *;
        return 200 '{"m.homeserver": {"base_url": "https://${domainName}"}}';
    }

    location /.well-known/matrix/server {
        default_type application/json;
        return 200 '{"m.server": "${domainName}:443"}';
    }
}
NGINXFULLEOF

# -------------------------------------------------------------------
# 12. Generate Synapse signing key
# -------------------------------------------------------------------
echo "=== Generating Synapse signing key ==="
docker run --rm \\
  -v "\${MATRIX_DIR}/synapse-signing-key:/data" \\
  ${DOCKER.SYNAPSE_IMAGE} generate

# Copy signing key to synapse data volume
# First start synapse briefly to create the volume, then copy
docker compose up -d synapse
sleep 3
docker compose cp "\${MATRIX_DIR}/synapse-signing-key/signing.key" synapse:/data/signing.key 2>/dev/null || true
docker compose down

# -------------------------------------------------------------------
# 13. Start all services
# -------------------------------------------------------------------
echo "=== Starting all services ==="
docker compose up -d
sleep 10

# -------------------------------------------------------------------
# 14. Certbot auto-renewal cron
# -------------------------------------------------------------------
cat > /etc/cron.d/certbot-renew <<'CRONEOF'
0 3 * * * root certbot renew --quiet --deploy-hook "cd ${INSTANCE_PATHS.MATRIX_ROOT} && docker compose exec nginx nginx -s reload"
CRONEOF
chmod 644 /etc/cron.d/certbot-renew

# -------------------------------------------------------------------
# 15. Systemd service for auto-start on reboot
# -------------------------------------------------------------------
cat > /etc/systemd/system/matrix.service <<SERVICEEOF
[Unit]
Description=Matrix Synapse (Docker Compose)
Requires=docker.service
After=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${INSTANCE_PATHS.MATRIX_ROOT}
ExecStart=/usr/local/lib/docker/cli-plugins/docker-compose up -d
ExecStop=/usr/local/lib/docker/cli-plugins/docker-compose down

[Install]
WantedBy=multi-user.target
SERVICEEOF

systemctl daemon-reload
systemctl enable matrix.service

# -------------------------------------------------------------------
# Done
# -------------------------------------------------------------------
echo "=== Matrix Synapse setup completed at $(date) ==="
echo "=== Test: curl https://${domainName}/_matrix/client/versions ==="
`;
}
