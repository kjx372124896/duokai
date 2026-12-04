CREATE SCHEMA IF NOT EXISTS shop_reports;
CREATE TABLE IF NOT EXISTS shop_reports."结构迁移" (
  "版本" integer PRIMARY KEY, "应用时间" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS shop_reports."报表导入" (
  "编号" uuid PRIMARY KEY, "批次编号" uuid NOT NULL, "店铺编号" uuid NOT NULL, "店铺名称" text NOT NULL,
  "报表类型" text NOT NULL CONSTRAINT "报表类型有效" CHECK("报表类型" IN ('product','content','site_cost_ratio')),
  "报表日期" date NOT NULL, "采集请求时间" timestamptz NOT NULL, "导入时间" timestamptz NOT NULL DEFAULT now(),
  "表头摘要" text NOT NULL, "原始表头" jsonb NOT NULL, "行数" integer NOT NULL,
  "文件编码" text NOT NULL, "文件清单" jsonb NOT NULL, "采集配置" jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_reports."报表日期索引" (
  "店铺编号" uuid NOT NULL, "报表类型" text NOT NULL, "报表日期" date NOT NULL,
  "导入编号" uuid NOT NULL REFERENCES shop_reports."报表导入"("编号"),
  PRIMARY KEY("店铺编号","报表类型","报表日期")
);
CREATE TABLE IF NOT EXISTS shop_reports."报表明细" (
  "店铺编号" uuid NOT NULL, "报表类型" text NOT NULL, "报表日期" date NOT NULL,
  "行号" integer NOT NULL, "导入编号" uuid NOT NULL REFERENCES shop_reports."报表导入"("编号"), "指标数据" jsonb NOT NULL,
  PRIMARY KEY("店铺编号","报表类型","报表日期","行号")
);
CREATE INDEX IF NOT EXISTS "报表明细日期索引" ON shop_reports."报表明细"("报表日期","店铺编号","报表类型");
ALTER TABLE shop_reports."报表导入" DROP CONSTRAINT IF EXISTS imports_report_type_check;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='shop_reports."报表导入"'::regclass AND conname='报表类型有效') THEN
    ALTER TABLE shop_reports."报表导入" ADD CONSTRAINT "报表类型有效" CHECK("报表类型" IN ('product','content','site_cost_ratio'));
  END IF;
END $$;
INSERT INTO shop_reports."结构迁移"("版本") VALUES (1),(2) ON CONFLICT DO NOTHING;

CREATE SCHEMA IF NOT EXISTS server_app;
CREATE TABLE IF NOT EXISTS server_app."设备" (
  "编号" uuid PRIMARY KEY, "公钥" text NOT NULL, "名称" text NOT NULL, "平台" text NOT NULL,
  "设备指纹" text NOT NULL, "创建时间" timestamptz NOT NULL DEFAULT now(), "最近在线时间" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app."账号" (
  "编号" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "用户名" text NOT NULL UNIQUE CHECK("用户名"=lower("用户名")),
  "显示名称" text NOT NULL, "密码摘要" text NOT NULL, "角色" text NOT NULL CHECK("角色" IN ('admin','client')),
  "启用" boolean NOT NULL DEFAULT true, "绑定设备编号" uuid REFERENCES server_app."设备"("编号"),
  "授权版本" integer NOT NULL DEFAULT 0, "创建时间" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app."登录会话" (
  "编号" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "令牌摘要" text NOT NULL UNIQUE,
  "账号编号" uuid NOT NULL REFERENCES server_app."账号"("编号"), "设备编号" uuid REFERENCES server_app."设备"("编号"),
  "登录渠道" text NOT NULL CHECK("登录渠道" IN ('admin','client')), "授权版本" integer NOT NULL,
  "请求校验令牌" text, "到期时间" timestamptz NOT NULL, "撤销时间" timestamptz, "创建时间" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS server_app."登录验证" (
  "编号" uuid PRIMARY KEY, "随机校验码" text NOT NULL, "账号编号" uuid NOT NULL REFERENCES server_app."账号"("编号"),
  "设备编号" uuid NOT NULL, "公钥" text NOT NULL, "名称" text NOT NULL, "平台" text NOT NULL, "设备指纹" text NOT NULL,
  "授权版本" integer NOT NULL, "到期时间" timestamptz NOT NULL, "使用时间" timestamptz
);
CREATE TABLE IF NOT EXISTS server_app."换机申请" (
  "编号" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "账号编号" uuid NOT NULL REFERENCES server_app."账号"("编号"),
  "原设备编号" uuid REFERENCES server_app."设备"("编号"), "设备编号" uuid NOT NULL, "公钥" text NOT NULL,
  "名称" text NOT NULL, "平台" text NOT NULL, "设备指纹" text NOT NULL, "申请授权版本" integer NOT NULL,
  "查询令牌摘要" text NOT NULL, "申请原因" text NOT NULL, "状态" text NOT NULL DEFAULT 'pending' CHECK("状态" IN ('pending','approved','rejected')),
  "审核人编号" uuid REFERENCES server_app."账号"("编号"), "审核说明" text, "创建时间" timestamptz NOT NULL DEFAULT now(), "审核时间" timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_device_change ON server_app."换机申请"("账号编号") WHERE "状态"='pending';
CREATE TABLE IF NOT EXISTS server_app."请求防重放" (
  "会话编号" uuid NOT NULL REFERENCES server_app."登录会话"("编号"), "随机校验码" text NOT NULL, "到期时间" timestamptz NOT NULL,
  PRIMARY KEY("会话编号","随机校验码")
);
CREATE INDEX IF NOT EXISTS nonce_expiration ON server_app."请求防重放"("到期时间");
CREATE TABLE IF NOT EXISTS server_app."店铺" (
  "编号" uuid PRIMARY KEY, "账号编号" uuid NOT NULL REFERENCES server_app."账号"("编号"), "店铺名称" text NOT NULL,
  "平台" text NOT NULL DEFAULT 'qianniu', "平台店铺标识" text, "启动网址" text NOT NULL,
  "备注" text NOT NULL DEFAULT '', "已归档" boolean NOT NULL DEFAULT false, "创建时间" timestamptz NOT NULL DEFAULT now(), "更新时间" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shops_owner ON server_app."店铺"("账号编号","已归档");
CREATE TABLE IF NOT EXISTS server_app."店铺平台账号" (
  "关联店铺编号" uuid PRIMARY KEY REFERENCES server_app."店铺"("编号"), "平台会员编号" text NOT NULL
);
CREATE TABLE IF NOT EXISTS server_app."采集批次" (
  "编号" uuid PRIMARY KEY, "账号编号" uuid NOT NULL REFERENCES server_app."账号"("编号"),
  "设备编号" uuid REFERENCES server_app."设备"("编号"), "状态" text NOT NULL, "任务内容" jsonb NOT NULL,
  "租约到期时间" timestamptz, "创建时间" timestamptz NOT NULL, "更新时间" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_batch ON server_app."采集批次"("账号编号") WHERE "状态"='running';
CREATE TABLE IF NOT EXISTS server_app."操作审计" (
  "编号" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "操作人编号" uuid REFERENCES server_app."账号"("编号"),
  "操作" text NOT NULL, "对象编号" uuid, "详情" jsonb NOT NULL DEFAULT '{}'::jsonb, "创建时间" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE shop_reports."报表导入" ADD COLUMN IF NOT EXISTS "账号编号" uuid REFERENCES server_app."账号"("编号");
CREATE INDEX IF NOT EXISTS imports_owner ON shop_reports."报表导入"("账号编号","导入时间");
CREATE OR REPLACE VIEW shop_reports."报表数据" AS
  SELECT r.*, i."店铺名称", i."原始表头", i."表头摘要", i."导入时间", i."账号编号"
  FROM shop_reports."报表明细" r JOIN shop_reports."报表导入" i ON i."编号"=r."导入编号";

-- Correct historical snapshots written before SQL dates were kept timezone-free.
UPDATE server_app."采集批次" b SET "任务内容"=jsonb_set(b."任务内容",'{reportDate}',to_jsonb(i."报表日期"::text))
FROM (SELECT "批次编号",min("报表日期") AS "报表日期" FROM shop_reports."报表导入" GROUP BY "批次编号" HAVING count(DISTINCT "报表日期")=1) i
WHERE b."编号"=i."批次编号" AND b."状态"='completed' AND b."任务内容"->>'reportDate' IS DISTINCT FROM i."报表日期"::text;

INSERT INTO shop_reports."结构迁移"("版本") VALUES(3);
