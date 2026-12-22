# GoBMP has no release since v1.0.2 (2022): the lab builds a pinned commit of the main branch.
FROM golang:1.26 AS build
ARG GOBMP_REF=193201e
RUN git clone https://github.com/sbezverk/gobmp.git /src && git -C /src checkout "$GOBMP_REF"
WORKDIR /src
RUN CGO_ENABLED=0 go build -o /gobmp ./cmd/gobmp

FROM gcr.io/distroless/static-debian12
COPY --from=build /gobmp /gobmp
ENTRYPOINT ["/gobmp"]
