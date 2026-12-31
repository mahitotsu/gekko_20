import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import type { Construct } from 'constructs';
import { BRANDS, type BankId } from '../../apps/bank/src/lib/brand.ts';

const root = new URL('../../', import.meta.url).pathname;

export interface BankStackProps extends StackProps {
  /** 銀行のページのドメイン。パスキーが結び付くので、公開後は変えない */
  domain: string;
  zone: { hostedZoneId: string; zoneName: string };
  certificate: acm.ICertificate;
  /** 銀行の名前、見た目、番号の先頭を決める */
  bankId: BankId;
  /** 決済会社のドメイン。カードの請求は、ここの署名だけを信じる */
  networkDomain: string;
  /** 振込をやり取りする、ほかの銀行のドメイン */
  peers: Partial<Record<BankId, string>>;
}

export class BankStack extends Stack {
  constructor(scope: Construct, id: string, props: BankStackProps) {
    super(scope, id, props);

    const table = (name: string) => new dynamodb.Table(this, name, {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const bankTable = table('BankTable');
    const authTable = table('AuthTable');
    authTable.addGlobalSecondaryIndex({ indexName: 'gsi1', partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING } });

    const fn = (name: string, entry: string, environment: NodejsFunctionProps['environment']) => new NodejsFunction(this, name, {
      entry: root + entry, handler: 'handler', runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64,
      memorySize: 1024, timeout: Duration.seconds(20), environment,
      projectRoot: root, depsLockFilePath: `${root}package-lock.json`,
      logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
      bundling: {
        format: OutputFormat.ESM, target: 'node24', minify: false, sourceMap: false,
        loader: { '.html': 'text', '.txt': 'text' }, externalModules: [],
        banner: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);",
      },
    });

    const issuer = `https://${props.domain}`;
    // コネクタの URL。トークンの宛先にもなるので、変えると接続がやり直しになる
    const resource = `${issuer}/bank/mcp`;
    const { short } = BRANDS[props.bankId];
    const common = {
      BANK_ID: props.bankId, BANK_TABLE: bankTable.tableName, ISSUER: issuer, RESOURCE: resource, NETWORK_ORIGIN: `https://${props.networkDomain}`,
      BANK_PEERS: JSON.stringify(Object.fromEntries(Object.entries(props.peers).map(([id, domain]) => [id, { origin: `https://${domain}`, signer: id }]))),
    };
    const auth = fn('Auth', 'apps/bank/src/auth/index.ts', {
      ...common, AUTH_TABLE: authTable.tableName, PUBLIC_HOST: props.domain,
    });
    authTable.grantReadWriteData(auth);
    bankTable.grantReadWriteData(auth);
    const authUrl = auth.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    const gatewayRole = new iam.Role(this, 'GatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    const gateway = new agentcore.CfnGateway(this, 'Gateway', {
      name: short, roleArn: gatewayRole.roleArn, authorizerType: 'CUSTOM_JWT',
      domainOverride: { defaultDomain: props.domain },
      authorizerConfiguration: {
        // CloudFront は Gateway に依存するので、循環しないように関数 URL から読む。発行者は独自ドメインのまま
        customJwtAuthorizer: { discoveryUrl: `${authUrl.url}.well-known/openid-configuration`, allowedAudience: [resource], allowedScopes: ['bank'] },
      },
    });
    gateway.node.addDependency(auth, authUrl);
    // GatewayUrl は末尾に /mcp が付くことがあるため、ID から組み立てる
    const gatewayHost = `${gateway.attrGatewayIdentifier}.gateway.bedrock-agentcore.${this.region}.amazonaws.com`;
    const toGateway: cloudfront.BehaviorOptions = {
      origin: new origins.HttpOrigin(gatewayHost, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    const distribution = new cloudfront.Distribution(this, 'AuthCdn', {
      domainNames: [props.domain], certificate: props.certificate, comment: `${short} auth pages`,
      defaultBehavior: {
        origin: new origins.FunctionUrlOrigin(authUrl),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      // MCP の本体だけを Gateway に送る。認証サーバーの案内は、Gateway だと関数 URL を載せてしまうので、認証サーバーが返す
      additionalBehaviors: { '/bank/*': toGateway },
    });
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', props.zone);
    const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'A', { zone, recordName: props.domain, target });
    new route53.AaaaRecord(this, 'Aaaa', { zone, recordName: props.domain, target });

    const mcp = fn('Mcp', 'apps/bank/src/mcp/index.ts', common);
    bankTable.grantReadWriteData(mcp);
    const mcpUrl = mcp.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    // 相手の銀行の答えがなかった振込の頼み直し。起動の回数だけの料金で、固定費はない
    const retry = fn('Retry', 'apps/bank/src/retry.ts', common);
    bankTable.grantReadWriteData(retry);
    new events.Rule(this, 'RetrySchedule', { schedule: events.Schedule.rate(Duration.minutes(5)), targets: [new LambdaFunction(retry, { retryAttempts: 0 })] });

    new agentcore.CfnGatewayTarget(this, 'BankTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier, name: 'bank',
      targetConfiguration: { http: { passthrough: { endpoint: mcpUrl.url.replace(/\/$/, ''), protocolType: 'MCP' } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
    });

    new CfnOutput(this, 'ConnectorUrl', { value: resource });
    new CfnOutput(this, 'AuthUrl', { value: issuer });
    new CfnOutput(this, 'GatewayDirectUrl', { value: `https://${gatewayHost}/bank/mcp` });
    new CfnOutput(this, 'BankTableName', { value: bankTable.tableName });
    new CfnOutput(this, 'AuthTableName', { value: authTable.tableName });
    new CfnOutput(this, 'McpDirectUrl', { value: mcpUrl.url });
  }
}
