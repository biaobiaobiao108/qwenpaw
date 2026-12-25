import {
  Alert,
  AutoComplete,
  DatePicker,
  Tabs,
  Segmented,
  Radio,
  Input,
  InputNumber,
  Select,
  Switch,
  Button,
  Checkbox,
} from "antd";
import { AppForm } from "../../../../components/ui/AppForm";
import dayjs, { type Dayjs } from "dayjs";
import { SettingsDrawer as Drawer } from "@/components/interaction/SettingsDrawer";
import InlineHelp from "@/components/InlineHelp";
import { NumberSlider } from "@/components/interaction/NumberSlider";
import { DurationWheel } from "@/components/interaction/DurationWheel";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FormInstance } from "antd";
import {
  requiresCronLocalProjectMapping,
  requiresCronImportReview,
  type CronDispatchTargetItem,
  type CronJobSpecOutput,
} from "../../../../api/types";
import { DEFAULT_FORM_VALUES } from "./constants";
import { ExecutionModelSelect } from "./ExecutionModelSelect";
import { RequestInput } from "./RequestInput";
import { useTimezoneOptions } from "../../../../hooks/useTimezoneOptions";
import styles from "../index.module.css";
import { useSettingsSearchSurface } from "@/pages/SettingsCenter/SettingsSearchRequest";

function ScheduleTime({
  value,
  onChange,
}: {
  value?: Dayjs;
  onChange?: (value: Dayjs) => void;
}) {
  return (
    <DurationWheel
      value={value ? value.hour() * 60 + value.minute() : 540}
      onChange={(minutes) =>
        onChange?.(
          (value || dayjs())
            .hour(Math.floor(minutes / 60))
            .minute(minutes % 60)
            .second(0),
        )
      }
    />
  );
}

type CronJob = CronJobSpecOutput;
type SelectOption = { value: string; label: string };

interface JobDrawerProps {
  open: boolean;
  editingJob: CronJob | null;
  form: FormInstance<CronJob>;
  saving: boolean;
  targetItems: CronDispatchTargetItem[];
  targetChannels: string[];
  targetsLoading: boolean;
  onReloadTargets: () => Promise<void>;
  onClose: () => void;
  onSubmit: (values: CronJob) => void | boolean | Promise<void | boolean>;
}

export function JobDrawer({
  open,
  editingJob,
  form,
  saving,
  targetItems,
  targetChannels,
  targetsLoading,
  onReloadTargets,
  onClose,
  onSubmit,
}: JobDrawerProps) {
  const { t } = useTranslation();
  const searchRequest = useSettingsSearchSurface("cron-jobs", open);
  const timezoneOptions = useTimezoneOptions();
  const [saveInboxTouched, setSaveInboxTouched] = useState(false);
  const [activeTab, setActiveTab] = useState("schedule");
  const [invalidField, setInvalidField] = useState<(string | number)[] | null>(
    null,
  );

  useEffect(() => {
    if (!invalidField) return;
    const frame = requestAnimationFrame(() => {
      form.scrollToField(invalidField, { block: "center", focus: true });
      setInvalidField(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [form, invalidField, activeTab]);
  const selectedChannel = AppForm.useWatch(["dispatch", "channel"], form);
  const selectedTaskType = AppForm.useWatch("task_type", form);
  const selectedTargetUserId = AppForm.useWatch(
    ["dispatch", "target", "user_id"],
    form,
  );

  const isEdit = !!editingJob;
  const importReviewRequired =
    editingJob !== null && requiresCronImportReview(editingJob);
  const projectMappingRequired =
    importReviewRequired &&
    editingJob !== null &&
    requiresCronLocalProjectMapping(editingJob);

  useEffect(() => {
    if (open) {
      setSaveInboxTouched(false);
      setActiveTab(searchRequest?.tabId ?? "schedule");
      setInvalidField(null);
      onReloadTargets().catch((error) =>
        console.error("Failed to reload cron dispatch targets", error),
      );
    }
  }, [open, editingJob?.id, onReloadTargets, searchRequest?.tabId]);

  useEffect(() => {
    if (selectedTaskType === "text") {
      form.setFieldValue(["dispatch", "silent"], false);
    }
  }, [form, selectedTaskType]);

  const mergeOptions = (
    values: Iterable<string>,
    selectedValue?: string,
    searchValue?: string,
  ): SelectOption[] => {
    const merged = new Set<string>();
    Array.from(values).forEach((value) => {
      if (value?.trim()) {
        merged.add(value.trim());
      }
    });
    if (selectedValue?.trim()) {
      merged.add(selectedValue.trim());
    }
    if (searchValue?.trim()) {
      merged.add(searchValue.trim());
    }
    return [...merged].sort().map((value) => ({ value, label: value }));
  };

  const channelOptions = useMemo(() => {
    return mergeOptions(targetChannels, selectedChannel);
  }, [selectedChannel, targetChannels]);

  const userOptions = useMemo(() => {
    const options = new Set<string>();
    targetItems.forEach((item) => {
      if (!selectedChannel || item.channel === selectedChannel) {
        options.add(item.user_id);
      }
    });
    return mergeOptions(options, selectedTargetUserId);
  }, [targetItems, selectedChannel, selectedTargetUserId]);

  const sessionOptions = useMemo(() => {
    const options = new Set<string>();
    targetItems.forEach((item) => {
      if (
        (!selectedChannel || item.channel === selectedChannel) &&
        (!selectedTargetUserId || item.user_id === selectedTargetUserId)
      ) {
        options.add(item.session_id);
      }
    });
    const selectedSessionId: string | undefined = form.getFieldValue([
      "dispatch",
      "target",
      "session_id",
    ]);
    return mergeOptions(options, selectedSessionId);
  }, [form, selectedChannel, selectedTargetUserId, targetItems]);

  return (
    <Drawer
      size={760}
      placement="right"
      title={editingJob ? t("cronJobs.editJob") : t("cronJobs.createJob")}
      open={open}
      onClose={onClose}
      destroyOnHidden
      footer={
        <div className={styles.formActions}>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="primary" loading={saving} onClick={() => form.submit()}>
            {t(isEdit ? "common.save" : "common.create")}
          </Button>
        </div>
      }
    >
      <AppForm
        form={form}
        layout="vertical"
        requiredMark={false}
        className={styles.jobEditor}
        onFinish={() => onSubmit(form.getFieldsValue(true))}
        onFinishFailed={({ errorFields }) => {
          const field = errorFields[0]?.name;
          if (!field) return;
          const root = field[0];
          if (
            root === "text" ||
            root === "task_type" ||
            (root === "request" && field[1] === "input")
          ) {
            setActiveTab("content");
          } else if (
            root === "dispatch" ||
            root === "save_result_to_inbox" ||
            (root === "request" && field[1] === "model_slot_override")
          ) {
            setActiveTab("delivery");
          } else if (root === "runtime") {
            setActiveTab("runtime");
          } else if (root !== "name" && root !== "request") {
            setActiveTab("schedule");
          }
          setInvalidField(field);
        }}
        initialValues={DEFAULT_FORM_VALUES}
      >
        <AppForm.Item name="id" hidden>
          <Input />
        </AppForm.Item>

        <AppForm.Item
          name="name"
          label={t("cronJobs.name")}
          rules={[{ required: true, message: t("cronJobs.pleaseInputName") }]}
          tooltip={t("cronJobs.nameTooltip")}
        >
          <Input placeholder={t("cronJobs.jobNamePlaceholder")} />
        </AppForm.Item>

        <AppForm.Item
          name="enabled"
          label={t("cronJobs.enabled")}
          valuePropName="checked"
          tooltip={
            importReviewRequired ? t("cronJobs.importReviewBlocked") : undefined
          }
        >
          <Switch disabled={importReviewRequired} />
        </AppForm.Item>

        {importReviewRequired && (
          <AppForm.Item
            name={["request", "request_context", "project_dir"]}
            label={t("cronJobs.importReviewProjectDirLabel")}
            tooltip={t("cronJobs.importReviewProjectDirTooltip")}
            extra={t("cronJobs.importReviewProjectDirExtra")}
            rules={
              projectMappingRequired
                ? [
                    {
                      required: true,
                      whitespace: true,
                      message: t("cronJobs.importReviewProjectDirRequired"),
                    },
                  ]
                : undefined
            }
          >
            <Input
              placeholder={t("cronJobs.importReviewProjectDirPlaceholder")}
              autoComplete="off"
            />
          </AppForm.Item>
        )}

        <AppForm.Item
          noStyle
          shouldUpdate={(prev, cur) =>
            prev.task_type !== cur.task_type ||
            prev.scheduleType !== cur.scheduleType ||
            prev.save_result_to_inbox !== cur.save_result_to_inbox
          }
        >
          {({ getFieldValue, setFieldValue }) => {
            if (!isEdit && !saveInboxTouched) {
              const taskType = getFieldValue("task_type");
              const scheduleType = getFieldValue("scheduleType");
              const expectedDefault = !(
                taskType === "text" && scheduleType === "cron"
              );
              if (getFieldValue("save_result_to_inbox") !== expectedDefault) {
                setFieldValue("save_result_to_inbox", expectedDefault);
              }
            }
            return null;
          }}
        </AppForm.Item>

        {searchRequest?.targetId === "cronJobs.executionModel" &&
          selectedTaskType !== "agent" && (
            <Alert
              type="info"
              data-settings-target="cronJobs.executionModel"
              title={t(
                "settingsCenter.searchAgentTaskOnly",
                "Execution models are available for agent tasks only.",
              )}
            />
          )}
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: "schedule",
              label: t("cronJobs.scheduleType"),
              forceRender: true,
              children: (
                <>
                  <AppForm.Item
                    name="scheduleType"
                    label={t("cronJobs.scheduleType")}
                    rules={[
                      {
                        required: true,
                        message: t("cronJobs.pleaseSelectScheduleType"),
                      },
                    ]}
                  >
                    <Segmented
                      block
                      options={[
                        {
                          value: "cron",
                          label: t("cronJobs.scheduleTypeRecurring"),
                        },
                        {
                          value: "once",
                          label: t("cronJobs.scheduleTypeOnce"),
                        },
                      ]}
                    />
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.scheduleType !== cur.scheduleType
                    }
                  >
                    {({ getFieldValue }) =>
                      getFieldValue("scheduleType") === "once" ? (
                        <>
                          <AppForm.Item
                            name="onceRunAt"
                            label={t("cronJobs.onceRunAt")}
                            rules={[
                              {
                                required: true,
                                message: t("cronJobs.pleaseInputRunAt"),
                              },
                            ]}
                          >
                            <DatePicker
                              showTime={{ format: "HH:mm" }}
                              format="YYYY-MM-DD HH:mm"
                              style={{ width: "100%" }}
                            />
                          </AppForm.Item>
                          <AppForm.Item
                            name="onceRepeatEnabled"
                            label={t("cronJobs.repeatEnabled")}
                            valuePropName="checked"
                            tooltip={t("cronJobs.repeatEnabledTooltip")}
                          >
                            <Switch />
                          </AppForm.Item>
                        </>
                      ) : null
                    }
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.scheduleType !== cur.scheduleType ||
                      prev.onceRepeatEnabled !== cur.onceRepeatEnabled ||
                      prev.onceRepeatEndType !== cur.onceRepeatEndType
                    }
                  >
                    {({ getFieldValue }) => {
                      if (
                        getFieldValue("scheduleType") !== "once" ||
                        !getFieldValue("onceRepeatEnabled")
                      ) {
                        return null;
                      }
                      const endType =
                        getFieldValue("onceRepeatEndType") || "never";
                      return (
                        <>
                          <AppForm.Item label={t("cronJobs.repeatFrequency")}>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                              }}
                            >
                              <span>{t("cronJobs.repeatEveryPrefix")}</span>
                              <AppForm.Item
                                name="onceRepeatEveryDays"
                                noStyle
                                rules={[
                                  {
                                    required: true,
                                    message: t(
                                      "cronJobs.pleaseInputRepeatEveryDays",
                                    ),
                                  },
                                ]}
                              >
                                <InputNumber min={1} style={{ width: 120 }} />
                              </AppForm.Item>
                              <span>{t("cronJobs.repeatEverySuffix")}</span>
                            </div>
                          </AppForm.Item>
                          <AppForm.Item
                            name="onceRepeatEndType"
                            label={t("cronJobs.repeatEndType")}
                            rules={[
                              {
                                required: true,
                                message: t(
                                  "cronJobs.pleaseSelectRepeatEndType",
                                ),
                              },
                            ]}
                          >
                            <Select>
                              <Select.Option value="never">
                                {t("cronJobs.repeatEndNever")}
                              </Select.Option>
                              <Select.Option value="until">
                                {t("cronJobs.repeatEndUntil")}
                              </Select.Option>
                              <Select.Option value="count">
                                {t("cronJobs.repeatEndCount")}
                              </Select.Option>
                            </Select>
                          </AppForm.Item>
                          {endType === "until" && (
                            <AppForm.Item
                              name="onceRepeatUntil"
                              label={t("cronJobs.repeatUntil")}
                              rules={[
                                {
                                  required: true,
                                  message: t("cronJobs.pleaseInputRepeatUntil"),
                                },
                              ]}
                            >
                              <DatePicker
                                showTime={{ format: "HH:mm" }}
                                format="YYYY-MM-DD HH:mm"
                                style={{ width: "100%" }}
                              />
                            </AppForm.Item>
                          )}
                          {endType === "count" && (
                            <AppForm.Item
                              name="onceRepeatCount"
                              label={t("cronJobs.repeatCount")}
                              rules={[
                                {
                                  required: true,
                                  message: t("cronJobs.pleaseInputRepeatCount"),
                                },
                              ]}
                            >
                              <InputNumber min={1} style={{ width: "100%" }} />
                            </AppForm.Item>
                          )}
                        </>
                      );
                    }}
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.scheduleType !== cur.scheduleType ||
                      prev.cronType !== cur.cronType
                    }
                  >
                    {({ getFieldValue }) => {
                      if (getFieldValue("scheduleType") !== "cron") {
                        return null;
                      }
                      const cronType = getFieldValue("cronType");
                      return (
                        <>
                          <AppForm.Item
                            label={t("cronJobs.frequency")}
                            required
                          >
                            <AppForm.Item name="cronType" noStyle>
                              <Radio.Group
                                className={styles.frequencyChoices}
                                optionType="button"
                                buttonStyle="solid"
                                options={[
                                  {
                                    value: "minutes",
                                    label: t("cronJobs.cronTypeMinutes"),
                                  },
                                  {
                                    value: "hourly",
                                    label: t("cronJobs.cronTypeHourly"),
                                  },
                                  {
                                    value: "daily",
                                    label: t("cronJobs.cronTypeDaily"),
                                  },
                                  {
                                    value: "weekly",
                                    label: t("cronJobs.cronTypeWeekly"),
                                  },
                                  {
                                    value: "monthly",
                                    label: t("cronJobs.cronTypeMonthly"),
                                  },
                                  {
                                    value: "custom",
                                    label: t("common.advancedSettings"),
                                  },
                                ]}
                              />
                            </AppForm.Item>
                          </AppForm.Item>
                          {cronType === "minutes" && (
                            <AppForm.Item
                              name="cronInterval"
                              initialValue={5}
                              label={t("cronJobs.intervalMinutes")}
                            >
                              <Select
                                options={[1, 2, 3, 5, 10, 15, 20, 30].map(
                                  (value) => ({
                                    value,
                                    label: t("cronJobs.everyMinutes", {
                                      count: value,
                                    }),
                                  }),
                                )}
                              />
                            </AppForm.Item>
                          )}
                          {cronType === "monthly" && (
                            <AppForm.Item
                              name="cronMonthDay"
                              initialValue={1}
                              label={t("cronJobs.monthDay")}
                              extra={t("cronJobs.shortMonthHint")}
                            >
                              <Select
                                options={Array.from(
                                  { length: 31 },
                                  (_, index) => ({
                                    value: index + 1,
                                    label: String(index + 1),
                                  }),
                                )}
                              />
                            </AppForm.Item>
                          )}
                          {["daily", "weekly", "monthly"].includes(
                            cronType,
                          ) && (
                            <AppForm.Item
                              name="cronTime"
                              label={t("cronJobs.cronTime")}
                              rules={[{ required: true }]}
                            >
                              <ScheduleTime />
                            </AppForm.Item>
                          )}
                        </>
                      );
                    }}
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.scheduleType !== cur.scheduleType ||
                      prev.cronType !== cur.cronType
                    }
                  >
                    {({ getFieldValue }) => {
                      if (getFieldValue("scheduleType") !== "cron") {
                        return null;
                      }
                      const cronType = getFieldValue("cronType");
                      if (cronType === "weekly") {
                        return (
                          <AppForm.Item
                            name="cronDaysOfWeek"
                            label={t("cronJobs.cronDaysOfWeek")}
                            rules={[
                              {
                                required: true,
                                message: t("cronJobs.selectAtLeastOneDay"),
                              },
                            ]}
                          >
                            <Checkbox.Group
                              options={[
                                {
                                  label: t("cronJobs.cronDayMon"),
                                  value: "mon",
                                },
                                {
                                  label: t("cronJobs.cronDayTue"),
                                  value: "tue",
                                },
                                {
                                  label: t("cronJobs.cronDayWed"),
                                  value: "wed",
                                },
                                {
                                  label: t("cronJobs.cronDayThu"),
                                  value: "thu",
                                },
                                {
                                  label: t("cronJobs.cronDayFri"),
                                  value: "fri",
                                },
                                {
                                  label: t("cronJobs.cronDaySat"),
                                  value: "sat",
                                },
                                {
                                  label: t("cronJobs.cronDaySun"),
                                  value: "sun",
                                },
                              ]}
                            />
                          </AppForm.Item>
                        );
                      }
                      return null;
                    }}
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.scheduleType !== cur.scheduleType ||
                      prev.cronType !== cur.cronType
                    }
                  >
                    {({ getFieldValue }) => {
                      if (getFieldValue("scheduleType") !== "cron") {
                        return null;
                      }
                      const cronType = getFieldValue("cronType");

                      if (cronType === "custom") {
                        return (
                          <AppForm.Item
                            name="cronCustom"
                            label={
                              <span>
                                {t("cronJobs.cronCustomExpression")}{" "}
                                <InlineHelp>
                                  {t("cronJobs.cronExample")}
                                </InlineHelp>
                              </span>
                            }
                            rules={[
                              {
                                required: true,
                                message: t("cronJobs.pleaseInputCron"),
                              },
                            ]}
                          >
                            <Input placeholder="0 9 * * *" />
                          </AppForm.Item>
                        );
                      }
                      return null;
                    }}
                  </AppForm.Item>

                  <AppForm.Item name={["schedule", "cron"]} hidden>
                    <Input />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["schedule", "timezone"]}
                    data-settings-target="cronJobs.scheduleTimezone"
                    label={t("cronJobs.scheduleTimezone")}
                    tooltip={t("cronJobs.timezoneTooltip")}
                  >
                    <Select
                      showSearch
                      placeholder={t("cronJobs.selectTimezone")}
                      filterOption={(input, option) =>
                        (option?.label?.toString() || "")
                          .toLowerCase()
                          .includes(input.toLowerCase())
                      }
                      options={timezoneOptions}
                    />
                  </AppForm.Item>
                </>
              ),
            },
            {
              key: "content",
              label: t("cronJobs.taskType"),
              forceRender: true,
              children: (
                <>
                  <AppForm.Item
                    name="task_type"
                    label={t("cronJobs.taskType")}
                    rules={[
                      {
                        required: true,
                        message: t("cronJobs.pleaseSelectTaskType"),
                      },
                    ]}
                    tooltip={t("cronJobs.taskTypeTooltip")}
                  >
                    <Select>
                      <Select.Option value="text">text</Select.Option>
                      <Select.Option value="agent">agent</Select.Option>
                    </Select>
                  </AppForm.Item>

                  <AppForm.Item
                    noStyle
                    shouldUpdate={(prev, cur) =>
                      prev.task_type !== cur.task_type
                    }
                  >
                    {({ getFieldValue }) => {
                      const taskType = getFieldValue("task_type");
                      const textRequired = taskType === "text";
                      const agentRequired = taskType === "agent";

                      return (
                        <>
                          <AppForm.Item
                            name="text"
                            label={t("cronJobs.text")}
                            required={textRequired}
                            rules={
                              textRequired
                                ? [
                                    {
                                      required: true,
                                      message: t(
                                        "cronJobs.pleaseInputMessageContent",
                                      ),
                                    },
                                  ]
                                : []
                            }
                            tooltip={t("cronJobs.textTooltip")}
                          >
                            <Input.TextArea
                              rows={3}
                              placeholder={t(
                                "cronJobs.taskDescriptionPlaceholder",
                              )}
                            />
                          </AppForm.Item>

                          <AppForm.Item
                            name={["request", "input"]}
                            label={t("cronJobs.requestInput")}
                            required={agentRequired}
                            rules={[
                              ...(agentRequired
                                ? [
                                    {
                                      required: true,
                                      message: t("cronJobs.pleaseInputRequest"),
                                    },
                                  ]
                                : []),
                              {
                                validator: (_, value) => {
                                  if (!value) return Promise.resolve();
                                  try {
                                    JSON.parse(value);
                                    return Promise.resolve();
                                  } catch {
                                    return Promise.reject(
                                      new Error(
                                        t("cronJobs.invalidJsonFormat"),
                                      ),
                                    );
                                  }
                                },
                              },
                            ]}
                            tooltip={t("cronJobs.requestInputTooltip")}
                          >
                            <RequestInput />
                          </AppForm.Item>
                        </>
                      );
                    }}
                  </AppForm.Item>
                </>
              ),
            },
            {
              key: "delivery",
              label: t("heartbeat.target"),
              forceRender: true,
              children: (
                <>
                  <AppForm.Item
                    name="save_result_to_inbox"
                    data-settings-target="cronJobs.saveResultToInbox"
                    label={t("cronJobs.saveResultToInbox")}
                    valuePropName="checked"
                    tooltip={t("cronJobs.saveResultToInboxTooltip")}
                  >
                    <Switch onChange={() => setSaveInboxTouched(true)} />
                  </AppForm.Item>
                  <AppForm.Item
                    name={["dispatch", "type"]}
                    label="DispatchType"
                    hidden
                  >
                    <Input disabled value="channel" />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["dispatch", "channel"]}
                    data-settings-target="cronJobs.dispatchChannel"
                    label={t("cronJobs.dispatchChannel")}
                    rules={[
                      {
                        required: true,
                        message: t("cronJobs.pleaseInputChannel"),
                      },
                    ]}
                    tooltip={t("cronJobs.dispatchChannelTooltip")}
                  >
                    <AutoComplete
                      notFoundContent={
                        targetsLoading ? t("common.loading") : null
                      }
                      placeholder="console"
                      options={channelOptions}
                      filterOption={(input, option) =>
                        (option?.label?.toString() || "")
                          .toLowerCase()
                          .includes(input.toLowerCase())
                      }
                    />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["dispatch", "target", "user_id"]}
                    data-settings-target="cronJobs.dispatchTargetUserId"
                    label={t("cronJobs.dispatchTargetUserId")}
                    rules={[
                      {
                        required: true,
                        message: t("cronJobs.pleaseInputUserId"),
                      },
                    ]}
                    tooltip={t("cronJobs.dispatchTargetUserIdTooltip")}
                  >
                    <AutoComplete
                      notFoundContent={
                        targetsLoading ? t("common.loading") : null
                      }
                      placeholder="admin"
                      options={userOptions}
                      filterOption={(input, option) =>
                        (option?.label?.toString() || "")
                          .toLowerCase()
                          .includes(input.toLowerCase())
                      }
                    />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["dispatch", "target", "session_id"]}
                    data-settings-target="cronJobs.dispatchTargetSessionId"
                    label={t("cronJobs.dispatchTargetSessionId")}
                    rules={[
                      {
                        required: true,
                        message: t("cronJobs.pleaseInputSessionId"),
                      },
                    ]}
                    tooltip={t("cronJobs.dispatchTargetSessionIdTooltip")}
                  >
                    <AutoComplete
                      notFoundContent={
                        targetsLoading ? t("common.loading") : null
                      }
                      placeholder="default"
                      options={sessionOptions}
                      filterOption={(input, option) =>
                        (option?.label?.toString() || "")
                          .toLowerCase()
                          .includes(input.toLowerCase())
                      }
                    />
                  </AppForm.Item>

                  {selectedTaskType === "agent" && (
                    <AppForm.Item
                      name={["request", "model_slot_override"]}
                      data-settings-target="cronJobs.executionModel"
                      label={t("cronJobs.executionModel")}
                      tooltip={t("cronJobs.executionModelTooltip")}
                    >
                      <ExecutionModelSelect />
                    </AppForm.Item>
                  )}

                  <AppForm.Item
                    name={["dispatch", "mode"]}
                    label={t("cronJobs.dispatchMode")}
                    tooltip={t("cronJobs.dispatchModeTooltip")}
                  >
                    <Select>
                      <Select.Option value="stream">stream</Select.Option>
                      <Select.Option value="final">final</Select.Option>
                    </Select>
                  </AppForm.Item>

                  <AppForm.Item
                    name={["dispatch", "silent"]}
                    data-settings-target="cronJobs.silentDelivery"
                    label={t("cronJobs.silentDelivery")}
                    valuePropName="checked"
                    tooltip={t("cronJobs.silentDeliveryTooltip")}
                  >
                    <Switch disabled={selectedTaskType !== "agent"} />
                  </AppForm.Item>
                  {selectedTaskType !== "agent" &&
                    searchRequest?.targetId === "cronJobs.silentDelivery" && (
                      <p role="status">
                        {t(
                          "settingsCenter.searchAgentTaskOnly",
                          "This setting is available for agent tasks only.",
                        )}
                      </p>
                    )}
                </>
              ),
            },
            {
              key: "runtime",
              label: t("common.advancedSettings"),
              forceRender: true,
              children: (
                <>
                  <AppForm.Item
                    name={["runtime", "share_session"]}
                    data-settings-target="cronJobs.runtimeShareSession"
                    label={t("cronJobs.runtimeShareSession")}
                    valuePropName="checked"
                    tooltip={t("cronJobs.shareSessionTooltip")}
                  >
                    <Switch defaultChecked />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["runtime", "tool_safety"]}
                    label={t("cronJobs.runtimeToolSafety")}
                    valuePropName="checked"
                    tooltip={t("cronJobs.toolSafetyTooltip")}
                  >
                    <Switch />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["runtime", "max_concurrency"]}
                    data-settings-target="cronJobs.runtimeMaxConcurrency"
                    label={t("cronJobs.runtimeMaxConcurrency")}
                    tooltip={t("cronJobs.runtimeMaxConcurrencyHelp")}
                  >
                    <InputNumber min={1} precision={0} />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["runtime", "timeout_seconds"]}
                    data-settings-target="cronJobs.runtimeTimeoutSeconds"
                    label={t("cronJobs.runtimeTimeoutSeconds")}
                    tooltip={t("cronJobs.timeoutSecondsTooltip")}
                  >
                    <NumberSlider
                      min={1}
                      max={3600}
                      label={t("cronJobs.runtimeTimeoutSeconds")}
                    />
                  </AppForm.Item>

                  <AppForm.Item
                    name={["runtime", "misfire_grace_seconds"]}
                    data-settings-target="cronJobs.runtimeMisfireGraceSeconds"
                    label={t("cronJobs.runtimeMisfireGraceSeconds")}
                    tooltip={t("cronJobs.misfireGraceSecondsTooltip")}
                  >
                    <NumberSlider
                      min={0}
                      max={3600}
                      label={t("cronJobs.runtimeMisfireGraceSeconds")}
                    />
                  </AppForm.Item>
                </>
              ),
            },
          ]}
        />
      </AppForm>
    </Drawer>
  );
}
