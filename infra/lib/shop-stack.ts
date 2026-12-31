import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import type { Construct } from 'constructs';

const root = new URL('../../', import.meta.url).pathname;

export interface ShopStackProps extends StackProps {
  domain: string;
  zone: { hostedZoneId: string; zoneName: string };
  certificate: acm.ICertificate;
  /** 請求と返金を送る決済会社 */
  networkDomain: string;
}

/** ダミーのお店。ログインがなくトークンの検証が要らないので、Gateway は使わない。使った分だけの料金で、固定費はない */
export class ShopStack extends Stack {
  constructor(scope: Construct, id: string, props: ShopStackProps) {
    super(scope, id, props);
    const table = new dynamodb.Table(this, 'ShopTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, timeToLiveAttribute: 'ttl', removalPolicy: RemovalPolicy.DESTROY,
    });
    const shop = new NodejsFunction(this, 'Shop', {
      entry: `${root}apps/shop/src/index.ts`, handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 1024, timeout: Duration.seconds(20), environment: { SHOP_TABLE: table.tableName, NETWORK_ORIGIN: `https://${props.networkDomain}` },
      projectRoot: root, depsLockFilePath: `${root}package-lock.json`,
      logGroup: new logs.LogGroup(this, 'ShopLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
      bundling: {
        format: OutputFormat.ESM, target: 'node24', minify: false, sourceMap: false, externalModules: [],
        banner: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);",
      },
    });
    table.grantReadWriteData(shop);
    const url = shop.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    const distribution = new cloudfront.Distribution(this, 'ShopCdn', {
      domainNames: [props.domain], certificate: props.certificate, comment: 'kokage-market',
      defaultBehavior: {
        origin: new origins.FunctionUrlOrigin(url),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
    });
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', props.zone);
    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'A', { zone, recordName: props.domain, target });
    new route53.AaaaRecord(this, 'Aaaa', { zone, recordName: props.domain, target });

    new CfnOutput(this, 'ConnectorUrl', { value: `https://${props.domain}/mcp` });
    new CfnOutput(this, 'ShopTableName', { value: table.tableName });
  }
}
