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
