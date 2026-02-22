/**
 * Shared constants for keri-matrix infrastructure
 *
 * Resource names are derived from stack names at runtime.
 * These slugs are appended to the stack name: {StackName}-{slug}
 */

/**
 * Slugs for resource names (appended to stack name)
 */
export const RESOURCE_SLUGS = {
  VPC: "vpc",
  SECURITY_GROUP: "sg",
  INSTANCE: "matrix",
  EIP: "eip",
  INSTANCE_ROLE: "role",
  RECOVERY_ALARM: "recovery",
} as const;

/**
 * Network ports
 */
export const PORTS = {
  SSH: 22,
  HTTP: 80,
  HTTPS: 443,
  MATRIX_FEDERATION: 8448,
  SYNAPSE_INTERNAL: 8008,
  POSTGRES_INTERNAL: 5432,
} as const;

/**
 * Docker image references
 */
export const DOCKER = {
  SYNAPSE_IMAGE: "matrixdotorg/synapse:latest",
  POSTGRES_IMAGE: "postgres:16-alpine",
  NGINX_IMAGE: "nginx:1.27-alpine",
} as const;

/**
 * EC2 defaults
 */
export const EC2_DEFAULTS = {
  INSTANCE_TYPE: "t3.medium",
  VOLUME_SIZE_GB: 30,
  VOLUME_TYPE: "gp3",
} as const;

/**
 * Paths on the EC2 instance
 */
export const INSTANCE_PATHS = {
  MATRIX_ROOT: "/opt/matrix",
  CERTBOT_WEBROOT: "/var/www/certbot",
  SETUP_LOG: "/var/log/matrix-setup.log",
} as const;
