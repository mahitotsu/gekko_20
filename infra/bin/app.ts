import { App, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { BankStack } from '../lib/bank-stack.ts';

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const domain = 'gekko-bank.mahitotsu.com';
const zone = { hostedZoneId: 'Z00285912B2ULPDZAM9V9', zoneName: 'mahitotsu.com' };

// CloudFront の証明書は us-east-1 に置く必要がある
const certStack = new Stack(app, 'GekkoBankCert', { env: { account, region: 'us-east-1' }, crossRegionReferences: true });
const certificate = new acm.Certificate(certStack, 'Certificate', {
  domainName: domain,
  validation: acm.CertificateValidation.fromDns(HostedZone.fromHostedZoneAttributes(certStack, 'Zone', zone)),
});

new BankStack(app, 'GekkoBank', {
  env: { account, region: 'ap-northeast-1' }, crossRegionReferences: true,
  description: 'Gekko Bank (dummy bank for MCP Apps feasibility)', domain, zone, certificate,
});
