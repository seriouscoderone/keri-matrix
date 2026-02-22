#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { MatrixServerStack } from "../lib/stacks/matrix-server-stack";

const app = new cdk.App();

// =======================================================================
// Configuration from CDK Context
// =======================================================================

const domainName =
  app.node.tryGetContext("domainName") || "matrix.seriouscoder.one";
const hostedZoneId = app.node.tryGetContext("hostedZoneId");
const certbotEmail = app.node.tryGetContext("certbotEmail");
const instanceType =
  app.node.tryGetContext("instanceType") || "t3.medium";
const volumeSizeGb =
  Number(app.node.tryGetContext("volumeSizeGb")) || 30;
const sshKeyName = app.node.tryGetContext("sshKeyName") || "";
const environment = app.node.tryGetContext("environment") || "prod";

// =======================================================================
// Validation
// =======================================================================

if (!hostedZoneId) {
  throw new Error(
    "hostedZoneId is required. Pass via CLI: -c hostedZoneId=ZXXXXXXXXXXXXX"
  );
}

if (!certbotEmail) {
  throw new Error(
    "certbotEmail is required. Pass via CLI: -c certbotEmail=you@example.com"
  );
}

// =======================================================================
// Environment
// =======================================================================

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION || "us-west-2";

if (!account) {
  throw new Error(
    "CDK_DEFAULT_ACCOUNT is required (Vpc.fromLookup needs a concrete account). " +
      "Run: export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)"
  );
}

const env = { account, region };

// =======================================================================
// Stack
// =======================================================================

new MatrixServerStack(app, "KeriMatrixStack", {
  env,
  domainName,
  hostedZoneId,
  certbotEmail,
  instanceType,
  volumeSizeGb,
  sshKeyName,
  environment,
  description: "KERI Matrix - Synapse homeserver on EC2 with Docker Compose",
});
