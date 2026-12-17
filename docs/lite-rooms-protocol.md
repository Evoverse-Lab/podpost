# Podpost Server API 2 群聊与实时协议

桌面 Worker 与内置 MCP 访问同一个服务。房间、卡片、Bot 和文件使用 REST；业务数据及按账号扇出的 SSE 事件由 SQLite 事务提交。桌面端根据可选的 Hindsight 连接独立启用知识库浏览、召回与归档。[协作架构](architecture.md) · [知识库扩展](hindsight-integration.md)

## 服务能力

公开健康检查和认证后的 /api/me 均报告 API 能力。dm、cards、attachments、rooms、botTriggers、hiddenConversations、selfCopy 和 inviteRegister 为 true；knowledge、archives 和 selfCopySplit 为 false。所有协作功能仅需 Podpost 账号。Hindsight 的地址、密钥和 bank 不出现在这些响应中。HTTP 会话通过成员注册、登录和令牌验证建立。客户端按规范化服务端点与成员隔离缓存、队列及事件游标。

## HTTP 通用约定

所有字段用 camelCase。表内写法 {name,type?} 表示 JSON 对象字段，问号表示省略，类型引用客户端 DTO；optional 字段省略，除非明确定义 null。所有成功 JSON 响应为 HTTP 200。出错为 {error:string,message:string}，error 是稳定机器码，message 是脱敏提示。Room、消息、附件及触发器的持有人均从 Bearer 会话确定，客户端不提交 actor 或 owner 覆盖身份。除健康、登录和注册外均须认证。URL 路径参数逐段编码，服务端解码一次。时间为 Unix 毫秒，游标、标识和租约以不透明字符串处理。房间、房间消息、触发器及附件 ID 使用小写 UUID 字符串。设备 ID 与 attemptId 为非空稳定字符串，最长 128 字节。

| HTTP | error | 条件 |
| --- | --- | --- |
| 400 | invalid_params、invalid_cursor、invalid_id | 字段、枚举、页长、游标作用域或标识不合法 |
| 401 | unauthorized、invalid_credentials | 无有效 Bearer 会话或登录失败 |
| 403 | forbidden | 已知成员缺少动作权限，或已知附件的读取被拒绝 |
| 404 | not_found、attachment_not_found | 房间、消息、触发器或附件不可见，非成员的私有资源与缺失资源可统一用 404 |
| 409 | id_conflict、invalid_state、claim_conflict、lease_lost | 幂等 ID 不同载荷，状态前置条件失败，或租约冲突/失效 |
| 409 | already_committed、part_conflict、upload_conflict、incomplete_upload、attachment_bound | 既有 Lite 附件错误 |
| 413 | payload_too_large、file_too_large | JSON、附件或页内单项大小超限 |
| 500、503 | internal_error、unavailable | 内部故障、暂时无法完成事务 |

注册保留既有 invalid_username、weak_password、invalid_invite（400）与 username_taken（409）。对未扩展 Lite 服务，未知端点仍为 404。群端点不接受未知字段。请求 JSON 至多 1 MiB；列表 success 响应至多 768 KiB UTF-8（包含 JSON envelope），逐项计入预算且遇到预算就停。任何单项不能形成一页时，拒绝产生该项的写入（413）。事务完成后再发 SSE，客户端不能依赖先观察 HTTP 还是先观察 SSE。

### 能力、账号与隐藏偏好

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET /api/health | 无 | {ok:true,api:2,capabilities:BackendCapabilities} |
| POST /api/register | {username,password,invite} | {ok:true} |
| POST /api/login | {username,password} | {token,username} |
| GET /api/preferences/hidden | 无 | HiddenPreferenceSnapshot |
| PUT /api/preferences/hidden | HiddenPreferenceSnapshot，允许只提交变动键 | HiddenPreferenceSnapshot，合并后全量 |

保留既有 DM、/api/me、/api/logout 与 /api/stream。Lite 的 HTTP 注册字段继续为 invite，Worker 将 inviteCode 映射到 invite。API 2 向下兼容现有 HTTP API 1 的路径与请求。

HiddenPreferenceSnapshot 为 {entries:{[key]:{hidden:boolean,at:number,action:"hide"|"unhide"|"message"}}}。key 为 dm:<username> 或 room:<roomId>，最长 512 字节，身份/会话仅限登录账号可访问的对象。at 是非负安全整数。hidden 必须与 action==="hide" 一致。逐键按 at 取较新值，同一 at 时 unhide > hide > message。保留 hidden:false 墓碑，缺失键表示本次输入没有更新。一次 PUT 事务性合并，重复同一值不产生事件。变更时向该账号全部设备写入 hidden_updated，entries 只带本次获胜键。前端现有 conversations.* 仍投影为 {hidden:{[key]:at}}，其中只含 hidden:true。

主动隐藏还按现有语义标记该会话截至 at 的可见消息为已读。新到达的对端 DM 或其他成员的非系统房间消息在其服务端 at 严格晚于隐藏记录时，写入 action:"message" 墓碑并发事件。补拉或 PUT 的离线旧隐藏记录也与该会话最新可见到达时间比较，避免旧隐藏覆盖已经到达的消息。自己的发件、系统行、等时或更早的消息不解隐藏。事务内完成相关偏好与消息更新。退群后不能 PUT 该房间偏好，客户端同时按房间权限清理本地展示。

## 房间与成员

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| POST /api/rooms | {roomId,roomType:"group",name,usernames,bots?} 或 {roomId,roomType:"thread",name?,usernames,bots?,deviceId?,rootCard} | {room:Room} |
| GET /api/rooms | roomType?、unreadOnly?、cursor?、limit? | {rooms:Room[],nextCursor:string\|null} |
| GET /api/rooms/:id | 无 | {room:Room} |
| PATCH /api/rooms/:id | {name}、{convert:true} 或 {botId,autoTrigger:boolean} 三选一 | {room:Room} |
| DELETE /api/rooms/:id | 无，显式解散 | {ok:true} |
| POST /api/rooms/:id/members | {usernames:string[]} 或 {bot:RoomBotInput} | {room:Room} |
| DELETE /api/rooms/:id/members/:memberId | 无 | 退群 {ok:true}；移除其他成员或 Bot {room:Room} |
| GET /api/preferences/bots | 无 | {autoTrigger:boolean} |
| PUT /api/preferences/bots | {autoTrigger:boolean} | {autoTrigger:boolean} |

- 创建固定群显式给 name，线程没给 name 时用首卡标题前 40 个 Unicode 码点。名称须非空且不超过 40 个码点。rootCard 为 {id,card:SharedCard,assignees?,mentions?,attachments?}。创建者自动加入。验证账户、Bot、首卡与附件后，在一个 BEGIN IMMEDIATE 中写入房间、成员、读游标、首卡与其触发及事件。首卡 seq 为 1，任一步失败则房间和首卡都不可见。首卡 attachment 绑定见附件章节。
- 只在创建线程时允许同一请求引入的本机 Bot 使用空 host.deviceId。请求顶层 deviceId 在出现这种占位时必填，Worker 使用自己的稳定设备 ID。将这些 Bot 绑定至 deviceId，并只替换首卡 mentions 与 assignees 里本次引入、owner 等于当前账号且恰好匹配的占位。入库前做此归一化，其他未知 ID 返回 400。人类成员 ID 是 user:<username>。Bot ID 形如 bot:<owner>:local:<deviceId>:<botName> 或 bot:<owner>:remote:<environment>:<botName>。每个变量段按 RFC 3986 百分号编码，十六进制大写。Bot 归调用者所有，hostName 只作显示。
- 创建采用客户端 roomId。同一创建者对同一 roomId 的等价创建返回当前投影，不追加首卡或事件。比较规范化请求，包括房间类型、名称、成员去重集合、按 ID 索引的 Bot 与首卡不可变数据。ID 被其他创建占用或内容变化时返回 409 id_conflict。只向当前有权限者返回已有投影。
- 人类成员可改名和拉有效账号，可添加自己的 Bot。创建者可踢其他人、转固定群与解散。Bot owner 可修改或移除自己的 Bot。群触发开关是房间内单个 Bot 的 autoTrigger。账号默认开关初始为 true，只用于新加入的 Bot，且允许显式覆盖。转固定群清除 rootCardId，保留全部历史和成员。
- 人类移除自己表示退群。移除一个人同时移除其拥有的 Bot 与读游标，清除其卡片租约及对应 Bot 租约。创建人离开后按 joinedAt、username 升序选最先加入的现成员接任，追加变更系统消息。没有人类成员就解散。显式解散追加系统消息，标记 dissolvedAt，清除卡片租约并使未完成 Bot 触发失效。保留尚为成员者对历史及解散摘要的读取，禁止写消息、触发执行及读取群附件。被移除者无读取权限。
- 新成员读游标初始化为加入前最后一个 seq。线程用创建事务中首卡插入之前的 seq 初始化，便于受邀者看到首卡。列表按 (createdAt,id) 降序，cursor 为绑定账号与过滤条件的 keyset 游标。limit 默认 50，范围 1–100。先过滤再进行分页，nextCursor 在无下一项时为 null。
- Room 含 hasCards:boolean、lastCardTitle?:string、openTodoCount:number、unreadCount:number、myReadSeq:number、revision:number。最新卡片按 seq 取，即便之后有普通文本仍保留标题。没有卡片时 hasCards 为 false 并省略 lastCardTitle。openTodoCount 统计来自其他成员、分配给当前用户或其 Bot（含 all）、未结单且本人未标处理的待办卡。hasPendingCard 等于 openTodoCount>0。unreadCount 统计高于 myReadSeq 的非本人非系统消息，排除已结单或本人已处理的卡。hasUnreadMention 为其中 @本人或 @all，或有交给本人的 pending_approval 触发。preview 为最新消息文本或卡片标题前 80 个码点，无消息时 preview 为空且 lastMessageAt 为 0。members 按 (joinedAt,id) 升序。revision 随实际改变房间、读游标、消息、卡片、触发器的事务递增，重复请求不递增。

## 群消息和卡片

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| GET /api/rooms/:id/messages | afterSeq? 或 beforeSeq?，另有 limit? | {messages:RoomMessage[],hasMore:boolean} |
| GET /api/rooms/:id/messages/:messageId | 无 | {message:RoomMessage} |
| POST /api/rooms/:id/messages | 下述 SendRoomMessage | {message:RoomMessage} |
| POST /api/rooms/:id/read | {upToSeq:number} | {myReadSeq:number} |
| POST /api/rooms/:id/cards/:cardId/handled | {handled:boolean} | {message:RoomMessage} |
| POST /api/rooms/:id/cards/:cardId/status | 下述 CardStatusInput | {message:RoomMessage} |

- SendRoomMessage 通用字段为 {id,replyTo?,mentions?:Mention[],attachments?:string[],origin?:MessageOrigin}，加 {type:"text",text} 或 {type:"card",card:SharedCard,assignees?:CardAssignees}，两者互斥。普通消息省略 senderKind 或使用 "human"。Bot 回复另加 {senderKind:"bot",senderBotId,triggerId,deviceId,leaseToken}。system 类型仅服务端生成。mentions 只接受结构化的 {kind:"human",id,username}、{kind:"bot",id,owner,botName} 或 {kind:"all"}。服务端核对成员和显示字段，去重。@all 只用于未读和提醒，不派生 Bot 触发。assignees 缺省为 all，否则为非空的有效成员 ID 集合。replyTo 必须引用同房间的已有消息。
- 服务端确定 from、at、roomId、seq、triggerDepth 与卡片可变状态。空白文本只有带附件才允许。发送前校验附件引用和消息大小。幂等签名包含房间、发送者和规范化不可变载荷，mentions 与 assignees 按集合处理，附件顺序保留。deviceId 和 leaseToken 不计入签名。经当前成员授权后，对相同签名返回原有 seq 和当前可见的消息状态，即使原租约已结束。ID 冲突返回 409，拒绝重复触发、插入或事件。一笔事务递增 room.last_seq，并写入消息、附件绑定、卡片、触发与事件；中途失败不消耗 seq。
- afterSeq 和 beforeSeq 为互斥的排他边界。afterSeq 从较旧向较新选，beforeSeq 和无游标从较新向较旧选。响应一律按 seq 升序。续页分别使用上一页末尾和首项的 seq。limit 默认 50，范围 1–100。由下一条可访问记录和页字节预算共同决定 hasMore。read 只接受 0…lastSeq，取现有值与请求的较大值，变动通知同账号设备。
- handled 只改变当前账号的个人标记，返回该人视角的 myHandled。群员可标处理或撤销。状态、结单和卡片租约不因该操作改变。handled 事件只给此账号。一次撤销不更改其他成员的个人状态。
- CardStatusInput 为 {action:"close"|"reopen"}、{action:"claim"|"release",agent,host} 或 {action:"status",state:CardStatus["state"],botId?,agent?,host?,workspaceName?,note?}。结单与重开允许作者、收件人或 assignees 为 all 时的有效成员，创建者也可重开。结单或重开清除卡片租约。个人/Bot 工作状态按 participantId upsert，Bot 必须归请求人所有。working、done 等工作状态既不结单也不标个人已处理。
- 卡片租约身份为 (username,agent,host)，期限 600 秒。打开卡片可由空闲/过期后的任意有效成员 claim，同身份 claim 延长。有效租约的其他身份获 409 claim_conflict。release 需要相同有效身份或租约已过期。cardState.claim 过期不可见。状态改动和租约改变向当前成员广播 room_card_state。

## 群附件

延用现有上传分片与 commit。分片大小 512 KiB（末片可短），最多四个文件，每条房间消息的附件总大小不超过 30,000,000 字节。附件内容、Content-Disposition、MIME 校验与清理继续遵循现有 Lite 服务器。

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| POST /api/attachments/:uploadId/parts/:n | application/octet-stream 原始字节，n 从 0 开始 | {ok:true} |
| POST /api/attachments/commit | {uploadId,name,size,mime,roomId?,messageId?}，两个群绑定字段同供同省 | {id,name,size,mime} |
| GET /api/attachments/:id/info | 无 | {name,size,mime} |
| GET /api/attachments/:id | 无 | 文件字节，既有安全响应头 |
| GET /api/attachments/:id/parts/:n | 无，n 从 0 开始 | 对应字节片，Content-Type: application/octet-stream |

1. 分片仅进入登录者私有暂存空间，同片同字节幂等。commit 以 (owner,uploadId) 去重，元数据或绑定目标变化返回 409 upload_conflict。正常 commit 后重试上传应该查 commit 结果。独立 DM commit 不提交房间字段，原 DM 读写行为仍有效。
2. 群 commit 保存对 roomId/messageId 的预绑定。若房间存在则必须是当前有效成员且未解散。线程首卡可预绑定尚未创建的 roomId。此时文件只有暂存元数据，不开放任何下载。发送或原子创建首卡时匹配 uploader、roomId、messageId 三项并完成绑定。消息的 attachment ID 有序、唯一、不可复用。群暂存与 DM 暂存不能互相绑定。一般失败后同 ID 重试可使用暂存文件。未绑定文件和分片按既有 24 小时规则清理。
3. 每次 info、整文件 GET、分片 GET 都重新验证附件已绑定至该房间内消息、房间未解散且调用者仍为该房间人类成员。上传者也受此规则约束。移出或退群事务提交后，后续读取立即 403 或 404。分片下标越界返回 404；返回数据禁止共享缓存和预签名绕过。已开始的传输不能收回已发送字节。

## Bot Presence、审批与执行租约

| 方法和路径 | 请求 | 成功响应 |
| --- | --- | --- |
| POST /api/presence | {deviceId,bots:PresenceBot[]} | {ok:true,expiresAt:number} |
| GET /api/rooms/:id/presence | 无，当前成员可读 | RoomPresence |
| GET /api/triggers/pending | roomId?、status?、cursor?、limit? | {triggers:BotTriggerRecord[],nextCursor:string\|null} |
| POST /api/triggers/:id/claim | {deviceId,attemptId} | {granted:false,trigger} 或 {granted:true,trigger,leaseToken,replyId} |
| POST /api/triggers/:id/start | {deviceId,leaseToken} | {started:boolean,trigger} |
| POST /api/triggers/:id/renew | {deviceId,leaseToken} | {trigger} |
| POST /api/triggers/:id/finish | {deviceId,leaseToken,status:"done",replyMessageId} 或 {deviceId,leaseToken,status:"failed",error} | {trigger} |
| POST /api/triggers/:id/approve | {} | {trigger} |
| POST /api/triggers/:id/reject | {} | {trigger} |

PresenceBot 为 {name,hostKey,agent}，hostKey 采用成员 ID 去掉 bot:<owner>: 前缀的后半部分。每设备每 30 秒心跳，服务端从收到时起记在线 90 秒。最多 100 个不同 Bot hostKey。GET 返回 {online:{[username]:{devices:number,bots:string[]}}}，只含有效人类成员的在线设备数和已在本房登记的在线 Bot hostKey 去重列表。保留稳定排序。只有可见结果改变时发布 room_presence，单纯延长在线时限不发布。清理过期状态可由周期任务和查询共同驱动，需产生离线变化事件。

触发器读写仅对 Bot owner，且调用方必须还是有效人类成员、目标 Bot 仍在房间、房间未解散。列表默认列出全部状态，机器人轮询可用 status=pending。排序为 (createdAt,id) 升序，分页与账号、roomId 和 status 绑定，默认 50 项，最多 100 项。leaseToken 只通过获准 claim 的响应返回，永不进入 trigger DTO 或 SSE。触发记录的状态如下。

1. 只为 triggerDepth=0 的消息中显式提到的每个有效 Bot 创建一次触发。Bot 回帖只允许回复该触发的源消息，深度为父消息 +1，不能触发下一轮。消息与触发写入同一事务，唯一键为 (roomId,messageId,botId)。
2. 自动进入 pending 的条件为该房间中这个 Bot 最近 60 秒内自动触发少于 5 次，且该 Bot 的 autoTrigger 已启用或发件人为其 owner。其他进入 pending_approval。审批/拒绝允许 pending_approval 和 expired，目标分别为 pending/rejected；同一目标重试成功。批准开启新的 600 秒待领窗口，手动批准不占自动限额。600 秒过期窗口用于已排队的 pending，不自动销毁未决定的审批记录。
3. claim 在事务中先处理已过期状态，再按 pending 原子 CAS 为 claimed，租期 300 秒。只有一个 claim 获准。本机 Bot 只可由绑定设备领取，远端 Bot 可由 owner 的任何设备领取。claimed 状态下同 deviceId、attemptId 重试返回同一租约和 replyId，其余争抢者返回 granted:false。start 用租约把 claimed CAS 为 running，仅首次返回 started:true。执行器只在 started:true 时启动 Agent。renew 仅对有效 claimed/running 租约，每 60 秒续约到当前时刻 +300 秒。
4. replyId 在该触发创建时由服务端固定，使用 UUIDv5 的标准 URL namespace，name 为 UTF-8 编码的 "podpost:lite:trigger-reply:" 加 trigger.id。执行器使用 claim 返回的 replyId 作 POST 消息 id；提交时必须校验持有设备、未过期的租约、running 状态、senderBotId、replyTo 与固定 ID。发布消息与登记触发的 replyMessageId 同一事务。finish 的 done 必须引用此已提交消息，failed 必须无已提交回帖且提交脱敏 error。重复 finish 只在同租约、相同终态与载荷时成功，任何已完成状态不能改写。若 finish 响应丢失，先按旧 ID 重试，严禁另发一条回复。
5. claimed 租约失效后，窗口内回 pending，超过 600 秒则 expired。running 租约失效后，已有回帖则收敛为 done；没有已提交回帖的运行达到从 start 起 1,800 秒则收敛为 failed 并写源卡对应 Bot 的 stalled。running 不回 pending，避免二次执行。Bot 被移出、owner 退群或群解散时，未完成触发改 failed 并清除租约，禁止旧执行器继续提交。

## SSE 和重放

继续使用 GET /api/stream 与 Bearer 认证，Content-Type 为 text/event-stream，保留现有 DM 事件。业务事件从同一个 SQLite events 表在事务中写入，按目标账号逐条写入。SSE 帧为 id: <十进制 events.seq>、event: <kind>、data: <一行 JSON> 与空行。事件是失效通知或偏好增量，不能用来绕过 REST 的实时鉴权。

| event | data | 接收方和动作 |
| --- | --- | --- |
| room_updated | {roomId,revision,removed?:true} | 成员查房间；read 仅给当前账号；移出者只收 removed:true 并清本地成员数据 |
| room_message | {roomId,messageId,seq} | 当前成员按 seq 拉取，含发送者的其他设备 |
| room_card_state | {roomId,cardId} | 当前成员拉卡状态；个人处理改动只发该账号 |
| room_trigger | {roomId,triggerId} | Bot owner 重查列表，认领须另走 claim |
| room_presence | {roomId} | 当前成员重新查询在线状态 |
| hidden_updated | {entries:{[key]:HiddenPreferenceEntry}} | 变更所属账号按 LWW 合并，不替换全量 |
| stream_reset | {reason:"cursor_expired"} | 旧游标不可完整重放时传送的控制帧，id 为当前高水位，不写入业务事件表 |

从 Last-Event-ID 严格大于该 ID 的地方按 seq 重放，随后继续实时推送。首次 SSE 响应头 X-Podpost-Event-ID 给出连接起始游标，首条事件前断线时也可用 Last-Event-ID 补收。无游标时从连接建立时的高水位开始，客户端连接后做基线拉取并处理在途失效事件。事件保存七天，按账号记录已删除的最大 seq。游标低于该账号保留水位或超过当前高水位时发 stream_reset，客户端丢弃原游标并重拉房间目录、增量消息、待执行触发、presence 和完整偏好。控制帧后继续推送高水位之后的事件。SSE 心跳注释不带 id。正常游标按账号和后端保存，重复事件按 id 去重，消息同样按 id/seq 去重。

向被移出者发仅含 roomId、revision 与 removed:true 的失效通知。延迟发送和重放的房间事件在出流前检查当前成员状态及加入时的事件水位，旧成员关系周期中的事件不能通过重新加入重放。room_trigger 还须校验有效 Bot 归属。过滤后仍推进服务端读游标，避免重复尝试同一失效记录。显式解散的历史只读通知可向保留的成员发送。SSE 断线不影响消息、触发、状态或隐藏偏好的持久化。

## SQLite schema 与事务约束

在现有 users、messages（DM）、attachments、attachment_parts 与 events 表上做增量迁移。启用 foreign_keys、WAL 和现有 busy timeout。DDL 中的 JSON TEXT 仅存校验后的对应 DTO 字段，可变状态与幂等签名单独存储。时间比较使用事务起始时的服务端毫秒。以下表名、主键、唯一约束和索引是实现所需的 schema，现有表及索引保持原样。

```sql
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  room_type TEXT NOT NULL CHECK(room_type IN ('group','thread')),
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(name),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
  root_card_id TEXT, dissolved_at INTEGER,
  creation_signature TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS rooms_root ON rooms(root_card_id) WHERE root_card_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rooms_keyset ON rooms(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  id TEXT NOT NULL, owner TEXT NOT NULL REFERENCES users(name),
  kind TEXT NOT NULL CHECK(kind IN ('human','bot')),
  joined_at INTEGER NOT NULL, joined_after_event_seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(room_id,id)
);
CREATE INDEX IF NOT EXISTS room_members_actor ON room_members(owner,kind,room_id);
CREATE INDEX IF NOT EXISTS room_members_succession ON room_members(room_id,kind,joined_at,owner);
CREATE UNIQUE INDEX IF NOT EXISTS room_human_owner ON room_members(room_id,owner) WHERE kind='human';

CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL, author TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('text','card','system')),
  at INTEGER NOT NULL, data TEXT NOT NULL, signature TEXT NOT NULL,
  UNIQUE(room_id,seq), UNIQUE(room_id,id)
);
CREATE INDEX IF NOT EXISTS room_messages_latest_card ON room_messages(room_id,seq DESC) WHERE type='card';

CREATE TABLE IF NOT EXISTS room_read_cursors (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  owner TEXT NOT NULL REFERENCES users(name),
  seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(room_id,owner)
);
CREATE TABLE IF NOT EXISTS room_card_state (
  card_id TEXT PRIMARY KEY REFERENCES room_messages(id),
  close TEXT NOT NULL, claim TEXT
);
CREATE TABLE IF NOT EXISTS room_card_statuses (
  card_id TEXT NOT NULL REFERENCES room_card_state(card_id),
  participant_id TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(card_id,participant_id)
);
CREATE TABLE IF NOT EXISTS room_card_marks (
  card_id TEXT NOT NULL REFERENCES room_card_state(card_id),
  owner TEXT NOT NULL REFERENCES users(name), at INTEGER NOT NULL,
  PRIMARY KEY(card_id,owner)
);

CREATE TABLE IF NOT EXISTS room_attachment_bindings (
  attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL, target_message_id TEXT NOT NULL,
  bound_message_id TEXT, position INTEGER,
  CHECK(bound_message_id IS NULL OR bound_message_id=target_message_id),
  CHECK((bound_message_id IS NULL)=(position IS NULL)),
  FOREIGN KEY(room_id,bound_message_id) REFERENCES room_messages(room_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS room_attachment_order
  ON room_attachment_bindings(bound_message_id,position) WHERE bound_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS room_bot_settings (
  owner TEXT PRIMARY KEY REFERENCES users(name),
  auto_trigger INTEGER NOT NULL CHECK(auto_trigger IN (0,1))
);
CREATE TABLE IF NOT EXISTS room_bot_triggers (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  message_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  owner TEXT NOT NULL REFERENCES users(name),
  requested_by TEXT NOT NULL REFERENCES users(name),
  status TEXT NOT NULL CHECK(status IN
    ('pending','pending_approval','claimed','running','done','failed','rejected','expired')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, window_start INTEGER NOT NULL,
  automatic INTEGER NOT NULL CHECK(automatic IN (0,1)),
  claimed_by_device TEXT, attempt_id TEXT, lease_token TEXT, lease_until INTEGER, started_at INTEGER,
  reply_id TEXT NOT NULL UNIQUE, reply_message_id TEXT UNIQUE, error TEXT,
  CHECK(reply_message_id IS NULL OR reply_message_id=reply_id),
  UNIQUE(room_id,message_id,bot_id),
  FOREIGN KEY(room_id,message_id) REFERENCES room_messages(room_id,id),
  FOREIGN KEY(room_id,reply_message_id) REFERENCES room_messages(room_id,id)
);
CREATE INDEX IF NOT EXISTS bot_triggers_owner_page ON room_bot_triggers(owner,created_at,id);
CREATE INDEX IF NOT EXISTS bot_triggers_owner_status ON room_bot_triggers(owner,status,created_at,id);
CREATE INDEX IF NOT EXISTS bot_triggers_rate
  ON room_bot_triggers(room_id,bot_id,created_at) WHERE automatic=1;
CREATE INDEX IF NOT EXISTS bot_triggers_lease ON room_bot_triggers(status,lease_until);

CREATE TABLE IF NOT EXISTS room_presence_devices (
  owner TEXT NOT NULL REFERENCES users(name), device_id TEXT NOT NULL,
  bots TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(owner,device_id)
);
CREATE INDEX IF NOT EXISTS room_presence_expiry ON room_presence_devices(expires_at);
CREATE TABLE IF NOT EXISTS hidden_preferences (
  owner TEXT NOT NULL REFERENCES users(name), conversation_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('hide','unhide','message')), at INTEGER NOT NULL,
  PRIMARY KEY(owner,conversation_key)
);
CREATE TABLE IF NOT EXISTS event_replay_floor (
  owner TEXT PRIMARY KEY REFERENCES users(name), expired_through INTEGER NOT NULL
);
```

现有 events(seq INTEGER PRIMARY KEY AUTOINCREMENT, owner, kind, payload, created_at) 继续依赖 (owner,seq) 与 created_at 两个索引。保留期清理时，在同一事务中单调推进每个账号的 event_replay_floor.expired_through，随后删除过期事件。房间成员加入时，将加入前的当前全局事件高水位存入 joined_after_event_seq。高水位通过 events 的自增序列取得，不能因删除事件回退。

room_attachment_bindings 中未发布的预绑定故意不直接引用 rooms，便于原子创建线程。原有 attachments.message_id 只用于 DM，更新过的清理逻辑仅清理未绑定 DM、未绑定群附件或孤儿分片，不清理已绑定的群附件。文件内容先 fsync，元数据提交后才能下载。检测到正被房间预绑定的附件时拒绝 DM bind。服务器序列化写事务，并在同一事务内核验成员与动作权限、变更主表并落事件。SSE 最早在提交后唤醒。

## API 2 验收行为

1. 固定群建群、成员增删、创建者顺延与最后成员退出；关联 Bot 和租约一同撤销。
2. 不建固定群发送线程首卡，首卡与成员原子可见，固定群转换后消息不变。
3. 多设备并行发消息、顺逆分页、同 ID 重试、读取游标及离线 SSE 追平。
4. 个人已处理与结单独立，卡片 claim 争抢、续期与释放；状态更新不改变结单。
5. 群附件仅在消息提交后可读，被移出或解散后元数据、整文件和分片均撤权。
6. Bot 在线设备汇总、审批/拒绝、限频、claim/renew/start/finish 的竞争与丢响应恢复；每触发最多一个回复且无循环。
7. 账号内双设备隐藏/恢复偏好与断线追平，严格较新的收信解隐藏，其他账号不可见。
