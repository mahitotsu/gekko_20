import { App, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { BRANDS } from '../../apps/bank/src/lib/brand.ts';
import { BankStack } from '../lib/bank-stack.ts';
import { NetworkStack } from '../lib/network-stack.ts';
import { ShopStack } from '../lib/shop-stack.ts';

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
const domain = 'gekko-bank.mahitotsu.com';
// ダミーのお店。銀行とは別の会社という設定なので、ドメインもスタックも分ける
const shopDomain = 'kokage-market.mahitotsu.com';
// 2 つ目の銀行と決済会社。どれも別の会社という設定なので、テーブルもスタックも分ける
const uminekoDomain = 'umineko-bank.mahitotsu.com';
const networkDomain = 'tsukikage-pay.mahitotsu.com';
const zone = { hostedZoneId: 'Z00285912B2ULPDZAM9V9', zoneName: 'mahitotsu.com' };

// CloudFront の証明書は us-east-1 に置く必要がある
const certStack = new Stack(app, 'GekkoBankCert', { env: { account, region: 'us-east-1' }, crossRegionReferences: true });
const certificate = new acm.Certificate(certStack, 'Certificate', {
  domainName: domain,
  validation: acm.CertificateValidation.fromDns(HostedZone.fromHostedZoneAttributes(certStack, 'Zone', zone)),
});

const shopCertificate = new acm.Certificate(certStack, 'ShopCertificate', {
  domainName: shopDomain,
  validation: acm.CertificateValidation.fromDns(HostedZone.fromHostedZoneAttributes(certStack, 'ShopZone', zone)),
});

const certificateFor = (id: string, domainName: string) => new acm.Certificate(certStack, `${id}Certificate`, {
  domainName, validation: acm.CertificateValidation.fromDns(HostedZone.fromHostedZoneAttributes(certStack, `${id}Zone`, zone)),
});
const uminekoCertificate = certificateFor('Umineko', uminekoDomain), networkCertificate = certificateFor('Network', networkDomain);

const common = { env: { account, region: 'ap-northeast-1' }, crossRegionReferences: true, zone };
new NetworkStack(app, 'TsukikagePay', {
  ...common, description: 'Tsukikage Pay (dummy card network for MCP Apps feasibility)', domain: networkDomain, certificate: networkCertificate,
  shopDomain, banks: { [BRANDS.gekko.issuer]: domain, [BRANDS.umineko.issuer]: uminekoDomain },
});
new BankStack(app, 'UminekoBank', {
  ...common, description: 'Umineko Bank (second dummy bank for MCP Apps feasibility)', domain: uminekoDomain, certificate: uminekoCertificate,
  bankId: 'umineko', networkDomain, peers: { gekko: domain },
});
new BankStack(app, 'GekkoBank', {
  ...common, description: 'Gekko Bank (dummy bank for MCP Apps feasibility)', domain, certificate,
  bankId: 'gekko', networkDomain, peers: { umineko: uminekoDomain },
});
new ShopStack(app, 'KokageMarket', {
  ...common, description: 'Kokage Market (dummy shops for MCP Apps feasibility)', domain: shopDomain, certificate: shopCertificate, networkDomain,
});
