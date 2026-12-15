![](https://res8.wxqcloud.qq.com.cn/wxdoc/6163fbb3-a233-4f05-ac34-c1df5d67eaf0.png)
      微信云托管


      无需服务器，1 分钟部署小程序/公众号后端服务
      [去官网了解详情](https://cloud.weixin.qq.com/cloudrun)

    开发优势


        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/944ec377-d0c5-434d-81be-f99364df80fe.png)

          开箱即用

            提供一切部署服务端应用基础设施，可根据自己的语言偏好编写代码，搭配 DevOps
            工作流高效构建和部署。无需运维管理，将你从各种基础架构工作中解放出来。




        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/bcf68d0d-79bf-4709-953e-7906e523ca4d.png)

          任意语言

            支持 Java、PHP、NodeJS、Python、Go 等任意语言，并提供 Spring Boot、Express、Django、Laravel
            等框架模板，无需改造平滑迁移现有业务上云。




        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/654af055-7714-45f6-81cf-b8ff066fc6ca.png)

          原生网关

            支持微信私有协议、HTTPS、WebSocket 等多种接入方式，提供防数据爬取、防 DNS 劫持、防 DDoS
            攻击能力，微信用户就近接入，拥有更快、更稳定的安全网络。




        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/5e2e25ba-d234-4a6a-b7ac-f7241247ac65.png)

          微信天然鉴权

            微信私有协议自动获取 OpenID、UnionID 等登录态信息；无需维护 access_token
            与证书，免鉴权调用微信开放接口；无需加解密，快速处理微信平台消息推送。




        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/3ebfe401-25de-407b-91bd-4ad09514dff6.png)

          极致弹性

            根据负载自动扩缩容，超细粒度资源控制，轻松应对流量变化。按实际使用量计费，精确到 100 毫秒。可自定义配置规则，设置常驻不销毁，消除冷启动带来的延时影响。




        ![](https://res8.wxqcloud.qq.com.cn/wxdoc/61925227-fc7d-4bd9-8b93-00e41075330d.png)

          安全稳定

            基于弹性容器及 VPC 网络隔离，提供应用运行时安全保障，精细资源访问权限控制，微信与腾讯云双重安全体系防护。可用性超过 99.99% ，微信团队提供专业保障。




    接入指引




          入门



            ![](https://res8.wxqcloud.qq.com.cn/wxdoc/47901d64-59bd-4dff-ab98-7f3c47e7b46a.png)





              ![](https://res8.wxqcloud.qq.com.cn/wxdoc/34c884dc-0a2e-42b0-b6d5-afe82c958b73.png)


                  无门槛部署

                    选择你喜欢的语言框架模板，快速部署专属于你的服务端。
                    [详情](quickstart/template/index)



                  公众号 H5 快速分发

                    公众号 H5 页面部署到云托管并快速分发展示需要准备的内容及操作步骤。
                    [详情](scene/deploy/static_h5)



                  第三方平台接入


                      一键搭建第三方平台后端服务，一键部署第三方平台管理工具，高效开展业务。

                    [详情](guide/open/index)




            开发




                    调用云托管服务

                      支持内网调用及公网调用两种方式 无需域名，为你的业务安全保驾护航。
                      [详情](development/call/index)



                    免鉴权云调用

                      与微信生态深度融合，开发者无需维护 access_token 全程不暴漏任何信息。
                      [详情](/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.md)



                    微信支付

                      免鉴权免证书调用，不依赖第三方模块，避免泄漏敏感信息，安全高效。
                      [详情](guide/weixin/pay)




                  CLI 工具

                    开发者能够在本地或者自定义 CI/CD 中快速进行版本创建和其他操作。

                  [详情](https://cloud.weixin.qq.com/cli/)



            调试






            本地调试

              本地构建镜像、微信信息和能力集成、线上 VPC 调试，小程序请求模拟等能力。
              [详情](guide/debug/index)



            云端调试

              模拟请求向服务的线上版本发起调用，测试服务的可用性。
              [详情](guide/service/debug)



            实时开发

              代码变动时，不需要重新构建和启动容器，即可查看变动后的效果。
              [详情](guide/debug/dev)





    能力概览

      [部署发布


          支持流水线、上传代码包、上传镜像等 3 种发布方式。](guide/service/online)
      [数据库


          Serverless 架构的云原生数据库，不使用不计费。](guide/mysql/index)
      [对象存储



            提供高可用、高稳定、强安全的云端存储服务。](guide/storage/index)
      [静态资源存储


          提供静态资源的便捷管理和极速分发。](guide/resource/index)
      [资源复用


          支持同主体下多个小程序/公众号使用。](guide/reuse/index)
      [自定义域名


          支持绑定自定义域名，对外直接访问。](guide/domain/index)
      [权限管理


          按不同角色设置细分权限，支持按微信号添加。](guide/authset/index)
      [监控告警


          支持详细的资源使用监控查看、自定义告警设置。](guide/monitor/index)

    帮助指引


        [视频教程


            微信云托管从入门到精通的教学、实战演练的教程学习](https://developers.weixin.qq.com/community/business/course/00068c2c0106c0667f5b01d015b80d)
        [社区问答


            问题咨询、经验交流，功能动态周报等](https://developers.weixin.qq.com/community/minihome/mixflow/1919566493118201863)
        [需求反馈


            提出优化建议、需要云托管支持更多其他能力等](https://developers.weixin.qq.com/community/minihome/mixflow/1919566493118201863)







        ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470735212869951.png)
        微信云托管


        无需服务器，1 分钟部署小程序/公众号后端服务
        [去官网了解详情](https://cloud.weixin.qq.com/cloudrun)

      开发优势



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E5%BC%80%E7%AE%B1%E5%8D%B3%E7%94%A8.svg?sign=99446bcc5a3db059161b37237aba4678&t=1656555248)
            开箱即用


            提供一切部署服务端应用基础设施，可根据自己的语言偏好编写代码，搭配 DevOps
            工作流高效构建和部署。无需运维管理，将你从各种基础架构工作中解放出来。




            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E4%BB%BB%E6%84%8F%E8%AF%AD%E8%A8%80.svg?sign=8ec6865f852e6d47a0dd832c66ccd0a2&t=1656555329)
            任意语言


            支持 Java、PHP、NodeJS、Python、Go 等任意语言，并提供 Spring Boot、Express、Django、Laravel
            等框架模板，无需改造平滑迁移现有业务上云。




            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E9%99%8D%E6%9C%AC%E5%A2%9E%E6%95%88.svg?sign=026e179d39778b8322828d8204671a5f&t=1656556638)
            原生网关


            支持微信私有协议、HTTPS、WebSocket 等多种接入方式，提供防数据爬取、防 DNS 劫持、防 DDoS
            攻击能力，微信用户就近接入，拥有更快、更稳定的安全网络。




            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E5%A4%A9%E7%84%B6%E5%BE%AE%E4%BF%A1%E9%89%B4%E6%9D%83.svg?sign=34bc330f3f0ae11ff7f5091882da94f7&t=1656555726)
            微信天然鉴权


            微信私有协议自动获取 OpenID、UnionID 等登录态信息；无需维护 access_token
            与证书，免鉴权调用微信开放接口；无需加解密，快速处理微信平台消息推送。




            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E8%87%AA%E5%8A%A8%E6%89%A9%E7%BC%A9%E5%AE%B9.svg?sign=9a4f8a6b37ea71b8688a0a28666e9607&t=1656555780)
            极致弹性


            根据负载自动扩缩容，超细粒度资源控制，轻松应对流量变化。按实际使用量计费，精确到 100 毫秒。可自定义配置规则，设置常驻不销毁，消除冷启动带来的延时影响。




            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E5%AE%89%E5%85%A8%E5%8F%AF%E9%9D%A0.svg?sign=71af34556b9c57fd1ddaf3c933aa6283&t=1656555831)
            安全稳定


            基于弹性容器及 VPC 网络隔离，提供应用运行时安全保障，精细资源访问权限控制，微信与腾讯云双重安全体系防护。可用性超过 99.99% ，微信团队提供专业保障。



      接入指引




              ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470763654633109.png)





              入门
              [无门槛部署](quickstart/template/index)
              选择你喜欢的语言框架模板，快速部署专属于你的服务端。
              [公众号 H5 快速分发](scene/deploy/static_h5)
              公众号 H5 页面部署到云托管并快速分发展示需要准备的内容及操作步骤。
              [第三方平台接入](guide/open/index)
              一键搭建第三方平台后端服务，一键部署第三方平台管理工具，助力服务商高效开展业务。
              开发
              [调用云托管服务](development/call/index)
              内网调用无需域名，经微信链路安全防刷防爬防工具，为你的业务安全保驾护航。
              [免鉴权云调用](/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.md)
              免鉴权调用微信开放服务接口，开发者无需维护 access_token。
              [微信支付](guide/weixin/pay)
              免鉴权免证书调用，不依赖第三方模块，免去泄漏证书、支付情况等其他敏感信息的风险。
              [CLI 工具](guide/cli/index)
              开发者能够在本地或者自定义 CI/CD 中快速进行版本创建和其他操作。
              调试
              [本地调试](guide/debug/index)
              支持在本地构建镜像和能力集成、线上 VPC 打通调试，小程序请求模拟等能力。
              [云端调试](guide/service/debug)
              模拟请求向服务的线上版本发起调用，测试服务的可用性。
              [实时开发](guide/debug/dev)
              代码变动时，不需要重新构建和启动容器，即可查看变动后的效果。



            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
            ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)



      能力概览



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E9%83%A8%E7%BD%B2%E5%8F%91%E5%B8%83.svg?sign=b87700f0218769634253b5de819257af&t=1656555909)
            [部署发布](guide/service/online)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E6%95%B0%E6%8D%AE%E5%BA%93.svg?sign=9df1bfd63992e66256194b42533f190d&t=1656555983)
            [数据库](guide/mysql/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E5%AF%B9%E8%B1%A1%E5%AD%98%E5%82%A8.svg?sign=56be335542ad167ad0fea518c5777d75&t=1656556028)
            [对象存储](guide/storage/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E9%9D%99%E6%80%81%E8%B5%84%E6%BA%90%E5%AD%98%E5%82%A8.svg?sign=fd1ae5288888e987fa0db5bd9df40acf&t=1656556291)
            [静态资源存储](guide/resource/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470747579156649.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E8%B5%84%E6%BA%90%E5%A4%8D%E7%94%A8.svg?sign=41e1cbb2eec7ae5c3dc7af655c5cb739&t=1656556344)
            [资源复用](guide/reuse/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E8%87%AA%E5%AE%9A%E4%B9%89%E5%9F%9F%E5%90%8D.svg?sign=07248b8ad7f8e3dc9430bd89cea59a90&t=1656556372)
            [自定义域名](guide/domain/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470747802652621.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E6%9D%83%E9%99%90%E7%AE%A1%E7%90%86.svg?sign=955f8827679061c6f2a98ef1c4a57b50&t=1656556424)
            [权限管理](guide/authset/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470747579156649.png)



            ![](https://7765-web-9gikcbug35bad3a8-1304825656.tcb.qcloud.la/%E7%9B%91%E6%8E%A7%E5%91%8A%E8%AD%A6.svg?sign=685377c158e47b3268a5e2f5ab0ae28a&t=1656556464)
            [监控告警](guide/monitor/index)

          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470747588331540.png)


      帮助指引


          [视频教程](https://developers.weixin.qq.com/community/business/course/00068c2c0106c0667f5b01d015b80d)
          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)


          [社区问答](https://developers.weixin.qq.com/community/minihome/mixflow/1919566493118201863)
          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)


          [需求反馈](https://developers.weixin.qq.com/community/minihome/mixflow/1919566493118201863)
          ![](https://codefun-proj-user-res-1256085488.cos.ap-guangzhou.myqcloud.com/62a2f58e5a7e3f03108d6b48/62a2f5adddda960011b2c9d8/16548470750239134634.png)
